import { BASE_FEE, Keypair, Networks, rpc, Transaction, TransactionBuilder } from '@stellar/stellar-sdk';
import { createPublicClient, createWalletClient, defineChain, encodeEventTopics, http, keccak256, numberToHex, parseTransaction, recoverTransactionAddress,
  TransactionReceiptNotFoundError, type Hex, type TransactionSerialized } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { evmMint } from './calls.js';
import { prepareStellarMint } from './intent.js';
import { routeCctpRelayers, type CctpMintHandler } from './mint.js';
import { EVM_MESSAGE_RECEIVED, verifiesEvmMint, verifiesStellarMint } from './receipts.js';
import { requireCctpRoute, STELLAR_CCTP_DOMAIN, STELLAR_TESTNET_CCTP_FORWARDER } from './registry.js';
import { CctpError, type CctpEvmCall, type CctpMintSubmission, type CctpPreparedMint, type CctpRelayer, type EvmCctpRoute } from './types.js';
import { normalizeTransactionHash } from './wire.js';
import { createSolanaMintHandler, type SolanaMintTransport } from './solana.js';
import { createSolanaRpcTransport, type SolanaRelaySettings } from './solana-rpc.js';
import { createAptosMintHandler, type AptosMintSettings, type AptosMintTransport } from './aptos-relay.js';
import { createStarknetMintHandler, type StarknetMintTransport, type StarknetRelaySettings } from './starknet-relay.js';
import { createOneShotEvmRelay, supportsOneShot, type OneShotSettings } from './oneshot.js';

const TX_DURATION_MS = 120_000;

export type StellarMintRpc = Pick<rpc.Server, 'getNetwork' | 'getAccount' | 'simulateTransaction' | 'sendTransaction' | 'getTransaction'>;

interface EvmMintReceipt {
  transactionHash: Hex;
  status: 'success' | 'reverted';
  blockNumber: bigint;
  logs: readonly { address: string; topics: readonly Hex[]; data: Hex }[];
}

export interface EvmMintTransport {
  getChainId(): Promise<number>;
  getBlockNumber?(): Promise<bigint>;
  getFinalizedNonce?(): Promise<number>;
  findFinalizedMintHashes?(nonce: Hex, fromBlock?: number): Promise<readonly Hex[]>;
  simulateMint(call: CctpEvmCall): Promise<void>;
  signMint(call: CctpEvmCall): Promise<Hex>;
  assertSignedMint?(call: CctpEvmCall, signed: Hex): Promise<void>;
  sendRawTransaction(serialized: Hex): Promise<Hex>;
  getTransactionReceipt(hash: Hex): Promise<EvmMintReceipt | undefined>;
}

export interface CctpRelayerSettings {
  stellar?: { rpcUrl: string; secret: string; feeLimit?: bigint };
  evm?: readonly { domain: number; rpcUrl: string; privateKey: Hex }[];
  oneShot?: OneShotSettings;
  solana?: SolanaRelaySettings;
  aptos?: AptosMintSettings;
  starknet?: StarknetRelaySettings;
}

export interface CctpRelayerTransportOverrides {
  stellar?: StellarMintRpc;
  evm?: ReadonlyMap<number, EvmMintTransport>;
  solana?: SolanaMintTransport;
  aptos?: AptosMintTransport;
  starknet?: StarknetMintTransport;
  handlers?: ReadonlyMap<number, CctpMintHandler>;
  now?: () => number;
}

function queued() {
  let previous: Promise<unknown> = Promise.resolve();
  return <T>(operation: () => Promise<T>): Promise<T> => {
    const result = previous.then(operation);
    previous = result.catch(() => undefined);
    return result;
  };
}

function stellarEvents(receipt: rpc.Api.GetSuccessfulTransactionResponse) {
  const meta = receipt.resultMetaXdr;
  if (meta.type === 'v4') return meta.value.operations.flatMap(operation => operation.events);
  if (meta.type === 'v3') return meta.value.sorobanMeta?.events ?? [];
  return receipt.events.contractEventsXdr.flat();
}

function stellarRelay(settings: NonNullable<CctpRelayerSettings['stellar']>, client: StellarMintRpc | undefined, now: () => number): CctpMintHandler {
  const signer = Keypair.fromSecret(settings.secret);
  const feeLimit = settings.feeLimit ?? 1_000_000_000n;
  const stellar = client ?? new rpc.Server(settings.rpcUrl, { timeout: 12_000, allowHttp: new URL(settings.rpcUrl).protocol === 'http:' });
  const submit = queued();
  const route = requireCctpRoute(STELLAR_CCTP_DOMAIN);
  async function check(prepared: CctpPreparedMint): Promise<void> {
    if (prepared.family !== 'stellar' || prepared.domain !== STELLAR_CCTP_DOMAIN || prepared.contract !== STELLAR_TESTNET_CCTP_FORWARDER ||
        prepared.token !== route.usdc || prepared.messageTransmitter !== route.messageTransmitter ||
        (await stellar.getNetwork()).passphrase !== Networks.TESTNET)
      throw new CctpError('CCTP_WRONG_NETWORK', 'The relayer must use the configured Stellar Testnet network.', 503);
  }
  async function prepareMint(prepared: CctpPreparedMint): Promise<CctpMintSubmission> {
    await check(prepared);
    const expiresAt = Math.floor((now() + TX_DURATION_MS) / 1000) * 1000;
    const source = await stellar.getAccount(signer.publicKey());
    if (source.accountId() !== signer.publicKey()) throw new CctpError('CCTP_MINT_REJECTED', 'Stellar returned an unexpected relay account.', 503);
    const tx = new TransactionBuilder(source, { fee: BASE_FEE, networkPassphrase: Networks.TESTNET })
      .addOperation(prepareStellarMint(prepared.message, prepared.attestation)).setTimebounds(0, expiresAt / 1000).build();
    const simulation = await stellar.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result)
      throw new CctpError('CCTP_MINT_REJECTED', 'Stellar could not simulate the CCTP mint.', 503);
    if (simulation.result.auth.length > 0)
      throw new CctpError('CCTP_MINT_UNEXPECTED_AUTH', 'Stellar returned unexpected authorization for the CCTP mint.', 409);
    const signed = rpc.assembleTransaction(tx, simulation).build();
    if (BigInt(signed.fee) > feeLimit) throw new CctpError('CCTP_SPONSOR_FEE_LIMIT', 'The Stellar mint fee exceeds the relay limit.', 503);
    signed.sign(signer);
    return { transactionHash: Buffer.from(signed.hash()).toString('hex'), expiresAt,
      preparedLedger: simulation.latestLedger, signedTransaction: signed.toXDR() };
  }
  async function broadcastMint(prepared: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    await check(prepared);
    let tx: Transaction;
    try {
      tx = new Transaction(submission.signedTransaction!, Networks.TESTNET);
      const hash = Buffer.from(tx.hash());
      const envelope = tx.toEnvelope();
      const operations = envelope.type === 'envelopeTypeTx' ? envelope.value.tx.operations : [];
      const [signature] = tx.signatures;
      const expected = prepareStellarMint(prepared.message, prepared.attestation);
      if (tx.source !== signer.publicKey() || hash.toString('hex') !== submission.transactionHash || operations.length !== 1 ||
          operations[0]?.toXdr('base64') !== expected.toXdr('base64') ||
          tx.signatures.length !== 1 || !signature || !Buffer.from(signer.signatureHint()).equals(signature.hint.value) ||
          !signer.verify(hash, signature.signature.value)) throw new Error('Mint journal mismatch.');
    } catch {
      throw new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved Stellar mint envelope is invalid.', 409);
    }
    try {
      const outcome = await stellar.sendTransaction(tx);
      const accepted = outcome.hash === submission.transactionHash && (outcome.status === 'PENDING' || outcome.status === 'DUPLICATE');
      return { ...submission, broadcastStatus: accepted ? 'submitted' : 'unknown' };
    } catch { return { ...submission, broadcastStatus: 'unknown' }; }
  }
  return {
    prepareMint, broadcastMint,
    submitMint: prepared => submit(async () => broadcastMint(prepared, await prepareMint(prepared))),
    async reconcileMint(prepared, transactionHash, submission) {
      await check(prepared);
      if (prepared.family !== 'stellar') throw new CctpError('CCTP_WRONG_NETWORK', 'The relay receipt must be on Stellar Testnet.', 503);
      const hash = normalizeTransactionHash('stellar', transactionHash);
      const result = await stellar.getTransaction(hash);
      if (result.txHash !== hash) return { status: 'verification_failed', transactionHash: hash };
      if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
        const closedAt = Number(result.latestLedgerCloseTime) * 1000;
        if (submission?.transactionHash === hash && submission.expiresAt && submission.preparedLedger && closedAt > submission.expiresAt) {
          const covered = result.oldestLedger > 0 && result.oldestLedger <= submission.preparedLedger + 1;
          return { status: covered ? 'failed' : 'verification_failed', transactionHash: hash };
        }
        return { status: 'pending', transactionHash: hash };
      }
      const receipt = { transactionHash: hash, ledger: result.ledger };
      try {
        if (result.feeBump || Buffer.from(new Transaction(result.envelopeXdr, Networks.TESTNET).hash()).toString('hex') !== hash)
          return { ...receipt, status: 'verification_failed' };
      } catch { return { ...receipt, status: 'verification_failed' }; }
      if (result.status === rpc.Api.GetTransactionStatus.FAILED) return { ...receipt, status: 'failed' };
      return { ...receipt, status: result.resultXdr.result.type === 'txSuccess' && verifiesStellarMint(prepared, stellarEvents(result)) ? 'confirmed' : 'verification_failed' };
    },
  };
}

function evmReceiptUnavailable() {
  return new CctpError('CCTP_EVM_RECEIPT_UNAVAILABLE', 'The EVM RPC did not return complete mint receipt evidence.', 503);
}

function evmTransport(route: EvmCctpRoute, url: string, privateKey: Hex): EvmMintTransport {
  const account = privateKeyToAccount(privateKey);
  const chain = defineChain({
    id: route.chainId, name: route.label, testnet: true,
    nativeCurrency: route.domain === 26 ? { name: 'USDC', symbol: 'USDC', decimals: 18 } : { name: 'Native currency', symbol: 'GAS', decimals: 18 },
    rpcUrls: { default: { http: [url] } },
  });
  const publicClient = createPublicClient({ chain, transport: http(url, { timeout: 12_000 }) });
  const wallet = createWalletClient({ account, chain, transport: http(url, { timeout: 12_000 }) });
  return {
    getChainId: () => publicClient.getChainId(),
    getBlockNumber: () => publicClient.getBlockNumber({ cacheTime: 0 }),
    getFinalizedNonce: () => publicClient.getTransactionCount({ address: account.address, blockTag: 'finalized' }),
    async findFinalizedMintHashes(nonce, fromBlock) {
      const topics = encodeEventTopics({ abi: [EVM_MESSAGE_RECEIVED], eventName: 'MessageReceived', args: { nonce } });
      const logs = await publicClient.request({ method: 'eth_getLogs', params: [{ address: route.messageTransmitter,
        fromBlock: fromBlock === undefined ? 'earliest' : numberToHex(fromBlock), toBlock: 'finalized', topics }] });
      if (!Array.isArray(logs) || logs.some(log => log?.removed !== false || !/^0x[0-9a-f]{64}$/i.test(log.transactionHash ?? '')))
        throw evmReceiptUnavailable();
      return logs.map(log => log.transactionHash!);
    },
    async simulateMint(call) {
      const result = await publicClient.call({ account, to: call.to, data: call.data, value: 0n });
      if (result.data !== `0x${'0'.repeat(63)}1`) throw new CctpError('CCTP_MINT_REJECTED', 'The CCTP contract did not accept the mint simulation.', 409);
    },
    async signMint(call) {
      const tx = await wallet.prepareTransactionRequest({ account, chain, to: call.to, data: call.data, value: 0n });
      return wallet.signTransaction(tx);
    },
    async assertSignedMint(call, signed) {
      try {
        const serializedTransaction = signed as TransactionSerialized;
        const tx = parseTransaction(serializedTransaction);
        if (tx.chainId === route.chainId && tx.type !== 'eip7702' && tx.to?.toLowerCase() === call.to.toLowerCase() &&
            tx.data === call.data && (tx.value ?? 0n) === 0n &&
            (await recoverTransactionAddress({ serializedTransaction })).toLowerCase() === account.address.toLowerCase()) return;
      } catch {
        // Unreadable transaction bytes also fail journal validation.
      }
      throw new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved EVM mint envelope is invalid.', 409);
    },
    sendRawTransaction: serializedTransaction => wallet.sendRawTransaction({ serializedTransaction }),
    async getTransactionReceipt(hash) {
      try { return await publicClient.getTransactionReceipt({ hash }); }
      catch (error) {
        if (error instanceof TransactionReceiptNotFoundError) return undefined;
        throw error;
      }
    },
  };
}

function evmRelay(route: EvmCctpRoute, evm: EvmMintTransport): CctpMintHandler {
  const submit = queued();
  async function check(prepared: CctpPreparedMint) {
    if (prepared.family !== 'evm' || prepared.domain !== route.domain || prepared.chainId !== route.chainId ||
        prepared.token !== route.usdc || prepared.tokenMessenger !== route.tokenMessenger ||
        prepared.messageTransmitter !== route.messageTransmitter || await evm.getChainId() !== route.chainId)
      throw new CctpError('CCTP_WRONG_NETWORK', 'The relayer must use the configured EVM Testnet network.', 503);
    return prepared;
  }
  async function prepareMint(input: CctpPreparedMint): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    const call = evmMint(route.messageTransmitter, prepared);
    const block = await evm.getBlockNumber?.();
    await evm.simulateMint(call);
    const signed = await evm.signMint(call);
    const preparedLedger = block !== undefined && block <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(block) : undefined;
    return { transactionHash: keccak256(signed), signedTransaction: signed, preparedLedger };
  }
  async function readJournal(prepared: CctpPreparedMint, submission: CctpMintSubmission) {
    const signed = submission.signedTransaction as Hex | undefined;
    if (!signed || !/^0x(?:[0-9a-f]{2})+$/i.test(signed) || keccak256(signed) !== submission.transactionHash)
      throw new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved EVM mint envelope is invalid.', 409);
    await evm.assertSignedMint?.(evmMint(route.messageTransmitter, prepared), signed);
    return signed;
  }
  async function broadcastMint(input: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    const signed = await readJournal(prepared, submission);
    try {
      const accepted = await evm.sendRawTransaction(signed) === submission.transactionHash;
      return { ...submission, broadcastStatus: accepted ? 'submitted' : 'unknown' };
    } catch { return { ...submission, broadcastStatus: 'unknown' }; }
  }

  type EvmMint = Extract<CctpPreparedMint, { family: 'evm' }>;
  type Outcome = Awaited<ReturnType<CctpMintHandler['reconcileMint']>>;
  function inspectReceipt(prepared: EvmMint, hash: Hex, receipt: EvmMintReceipt): Outcome {
    if (receipt.transactionHash.toLowerCase() !== hash) return { status: 'verification_failed', transactionHash: hash };
    const ledger = receipt.blockNumber <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(receipt.blockNumber) : undefined;
    if (receipt.status === 'reverted') return { status: 'failed', transactionHash: hash, ledger };
    const confirmed = receipt.status === 'success' && verifiesEvmMint(prepared, receipt.logs);
    return { status: confirmed ? 'confirmed' : 'verification_failed', transactionHash: hash, ledger };
  }

  async function reconcileMissingMint(prepared: EvmMint, hash: Hex, submission?: CctpMintSubmission): Promise<Outcome> {
    const pending = { status: 'pending', transactionHash: hash } as const;
    if (!submission?.signedTransaction || submission.transactionHash !== hash || !evm.getFinalizedNonce || !evm.findFinalizedMintHashes)
      return pending;
    const signed = await readJournal(prepared, submission);
    const { nonce } = parseTransaction(signed as TransactionSerialized);
    const finalizedNonce = await evm.getFinalizedNonce();
    if (nonce === undefined || !Number.isSafeInteger(finalizedNonce) || finalizedNonce < 0) throw evmReceiptUnavailable();
    if (finalizedNonce <= nonce) return pending;
    const hashes = [...new Set((await evm.findFinalizedMintHashes(prepared.nonce, submission.preparedLedger))
      .map(candidate => normalizeTransactionHash('evm', candidate) as Hex))];
    if (hashes.length === 0) return { status: 'failed', transactionHash: hash };
    if (hashes.length !== 1) throw evmReceiptUnavailable();
    const recoveredHash = hashes[0]!;
    const receipt = await evm.getTransactionReceipt(recoveredHash);
    if (!receipt) throw evmReceiptUnavailable();
    const recovered = inspectReceipt(prepared, recoveredHash, receipt);
    if (recovered.status !== 'confirmed') throw evmReceiptUnavailable();
    return recovered;
  }

  return {
    prepareMint, broadcastMint,
    submitMint: prepared => submit(async () => broadcastMint(prepared, await prepareMint(prepared))),
    async reconcileMint(input, transactionHash, submission) {
      const prepared = await check(input);
      const hash = normalizeTransactionHash('evm', transactionHash) as Hex;
      const result = await evm.getTransactionReceipt(hash);
      return result ? inspectReceipt(prepared, hash, result) : reconcileMissingMint(prepared, hash, submission);
    },
  };
}

function hasStarknetSdk(): boolean {
  try { return !!import.meta.resolve('starknet'); }
  catch { return false; }
}

export function createCctpRelayer(settings: CctpRelayerSettings = {}, overrides: CctpRelayerTransportOverrides = {}): CctpRelayer {
  const handlers = new Map(overrides.handlers);
  if (settings.stellar) handlers.set(STELLAR_CCTP_DOMAIN, stellarRelay(settings.stellar, overrides.stellar, overrides.now ?? Date.now));
  if (settings.solana) handlers.set(5, createSolanaMintHandler(overrides.solana ?? createSolanaRpcTransport(settings.solana)));
  if (settings.aptos) handlers.set(9, createAptosMintHandler(settings.aptos, overrides.aptos));
  if (settings.starknet && (overrides.starknet || hasStarknetSdk()))
    handlers.set(25, createStarknetMintHandler(settings.starknet, overrides.starknet));
  for (const setting of settings.evm ?? []) {
    const route = requireCctpRoute(setting.domain);
    if (route.family !== 'evm' || handlers.has(route.domain))
      throw new CctpError('CCTP_INVALID_RELAYER', 'Each EVM relayer requires a distinct EVM Testnet domain.');
    const override = overrides.evm?.get(route.domain);
    const handler = override ? evmRelay(route, override)
      : settings.oneShot && supportsOneShot(route)
        ? createOneShotEvmRelay(route, setting.rpcUrl, setting.privateKey, settings.oneShot)
        : evmRelay(route, evmTransport(route, setting.rpcUrl, setting.privateKey));
    handlers.set(route.domain, handler);
  }
  return routeCctpRelayers(handlers);
}
