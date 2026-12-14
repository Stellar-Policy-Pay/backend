import { createHash } from 'node:crypto';
import type { Hex } from 'viem';
import { APTOS_TESTNET_RECEIVE_MESSAGE } from './aptos-scripts.js';
import { createAptosWireSigner } from './aptos-wire.js';
import type { CctpMintHandler } from './mint.js';
import { requireCctpRoute } from './registry.js';
import { CctpError, type CctpAptosScript, type CctpMintSubmission, type CctpPreparedMint } from './types.js';
import { asHex, normalizeTransactionHash, STANDARD_FINALITY } from './wire.js';

const APTOS_DOMAIN = 9;
const APTOS_TESTNET_CHAIN_ID = 2;
const MESSAGE_BODY_OFFSET = 148;
const FEE_OFFSET = MESSAGE_BODY_OFFSET + 164;
const APTOS_TRANSACTION_PREFIX = createHash('sha3-256').update('APTOS::Transaction').digest();
const APTOS_TRANSACTION_TTL_SECONDS = 120;
type AptosMint = Extract<CctpPreparedMint, { family: 'aptos' }>;

export interface AptosMintSettings {
  rpcUrl: string;
  privateKey: Hex;
}

export interface AptosMintReceipt {
  type: string;
  hash: string;
  success?: boolean;
  version?: string;
  payload?: { type: string; code?: { bytecode?: string }; type_arguments?: readonly unknown[]; arguments?: readonly unknown[] };
  events?: readonly { type: string; data: unknown }[];
}

interface AptosLedger {
  chainId: number;
  ledgerTimestamp: string;
  ledgerVersion: string;
  oldestLedgerVersion: string;
}

export interface AptosMintTransport {
  getNetwork(): Promise<AptosLedger>;
  signMint(script: CctpAptosScript): Promise<{ signedTransaction: Hex; expiresAt: number }>;
  assertSignedMint?(signed: Hex, script: CctpAptosScript, expiresAt: number): Promise<void>;
  broadcastMint(signedTransaction: Hex): Promise<string>;
  getTransaction(hash: Hex): Promise<AptosMintReceipt | undefined>;
  isNonceUsed?(transmitter: string, nonce: Hex): Promise<boolean>;
  findMintReceipts?(): Promise<readonly AptosMintReceipt[]>;
}

export function hashAptosSignedTransaction(signed: Hex): Hex {
  if (!/^0x(?:[0-9a-f]{2})+$/i.test(signed) || signed.length > 262_146)
    throw new CctpError('CCTP_MINT_JOURNAL_INVALID', 'The Aptos mint journal has invalid signed transaction bytes.', 409);
  return asHex(createHash('sha3-256').update(APTOS_TRANSACTION_PREFIX).update(Buffer.from([0]))
    .update(Buffer.from(signed.slice(2), 'hex')).digest());
}

function unsignedInteger(value: unknown): bigint | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value);
  if (typeof value === 'string' && /^\d{1,78}$/.test(value)) return BigInt(value);
}

function sameAddress(value: unknown, expected: string): boolean {
  return typeof value === 'string' && /^0x[0-9a-f]{1,64}$/i.test(value) && BigInt(value) === BigInt(expected);
}

function sameBytes(value: unknown, expected: Hex): boolean {
  if (typeof value === 'string') return value.toLowerCase() === expected.toLowerCase();
  return Array.isArray(value) && value.length * 2 + 2 === expected.length &&
    value.every(byte => Number.isInteger(byte) && byte >= 0 && byte <= 255) && asHex(Uint8Array.from(value)) === expected.toLowerCase();
}

function eventFrom(type: string, address: string, declaration: string): boolean {
  const [emitter, module, name, extra] = type.split('::');
  return extra === undefined && `${module}::${name}` === declaration && sameAddress(emitter, address);
}

export function verifiesAptosMint(expected: AptosMint, receipt: AptosMintReceipt): boolean {
  const payload = receipt.payload;
  const parameters = payload?.arguments;
  if (receipt.type !== 'user_transaction' || receipt.success !== true || payload?.type !== 'script_payload' ||
      !sameBytes(payload.code?.bytecode, APTOS_TESTNET_RECEIVE_MESSAGE) || payload.type_arguments?.length !== 0 ||
      parameters?.length !== 2 || !sameBytes(parameters[0], expected.message) || !sameBytes(parameters[1], expected.attestation) ||
      !Array.isArray(receipt.events)) return false;

  const messageBody: Hex = `0x${expected.message.slice(2 + MESSAGE_BODY_OFFSET * 2)}`;
  const fee = BigInt(`0x${expected.message.slice(2 + FEE_OFFSET * 2, 2 + (FEE_OFFSET + 32) * 2)}`);
  let received = 0;
  let minted = 0;
  for (const event of receipt.events) {
    if (typeof event?.type !== 'string' || typeof event.data !== 'object' || !event.data) continue;
    const data = event.data as Record<string, unknown>;
    if (eventFrom(event.type, expected.messageTransmitter, 'message_transmitter::MessageReceived') &&
        unsignedInteger(data.source_domain) === BigInt(expected.sourceDomain) && unsignedInteger(data.nonce) === BigInt(expected.nonce) &&
        sameAddress(data.sender, expected.expectedSender) && (unsignedInteger(data.finality_threshold_executed) ?? 0n) >= BigInt(STANDARD_FINALITY) &&
        sameBytes(data.message_body, messageBody)) received++;
    if (eventFrom(event.type, expected.tokenMessenger, 'token_messenger_minter::MintAndWithdraw') &&
        sameAddress(data.mint_recipient, expected.expectedRecipient) && sameAddress(data.mint_token, expected.token) &&
        unsignedInteger(data.fee_collected) === fee && unsignedInteger(data.amount) === BigInt(expected.expectedAmountUnits)) minted++;
  }
  return received === 1 && minted === 1;
}

function versionNumber(value: unknown): number | undefined {
  const number = unsignedInteger(value);
  return number !== undefined && number <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(number) : undefined;
}

function scriptForMint(mint: AptosMint): CctpAptosScript {
  return { bytecode: APTOS_TESTNET_RECEIVE_MESSAGE, functionArguments: [
    { type: 'vector_u8', value: mint.message }, { type: 'vector_u8', value: mint.attestation },
  ] };
}

export function createAptosMintHandler(settings: AptosMintSettings, transport: AptosMintTransport = aptosSdkTransport(settings)): CctpMintHandler {
  const route = requireCctpRoute(APTOS_DOMAIN);
  async function check(prepared: CctpPreparedMint) {
    if (prepared.family !== 'aptos' || prepared.domain !== APTOS_DOMAIN || prepared.token !== route.usdc ||
        prepared.messageTransmitter !== route.messageTransmitter || prepared.tokenMessenger !== route.tokenMessenger)
      throw new CctpError('CCTP_WRONG_NETWORK', 'The relayer must use Aptos Testnet CCTP contracts.', 503);
    const network = await transport.getNetwork();
    if (network.chainId !== APTOS_TESTNET_CHAIN_ID)
      throw new CctpError('CCTP_WRONG_NETWORK', 'The Aptos RPC must use Testnet.', 503);
    return { prepared, network };
  }

  async function prepareMint(input: CctpPreparedMint): Promise<CctpMintSubmission> {
    const { prepared, network } = await check(input);
    if (await transport.isNonceUsed?.(prepared.messageTransmitter, prepared.nonce)) {
      const receipts = await transport.findMintReceipts?.();
      const matches = receipts?.filter(candidate => verifiesAptosMint(prepared, candidate));
      if (matches?.length === 1) return { transactionHash: normalizeTransactionHash('aptos', matches[0]!.hash), broadcastStatus: 'submitted' };
      throw new CctpError('CCTP_APTOS_NONCE_USED', 'The Aptos CCTP nonce was already processed. Check the destination receipt.', 503);
    }
    const script = scriptForMint(prepared);
    const { signedTransaction, expiresAt } = await transport.signMint(script);
    const transactionHash = hashAptosSignedTransaction(signedTransaction);
    return { transactionHash, signedTransaction, expiresAt, preparedLedger: versionNumber(network.ledgerVersion) };
  }

  async function broadcastMint(input: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    const { prepared } = await check(input);
    const signed = submission.signedTransaction as Hex | undefined;
    if (!signed || !submission.expiresAt || hashAptosSignedTransaction(signed) !== submission.transactionHash)
      throw new CctpError('CCTP_MINT_JOURNAL_INVALID', 'The signed Aptos mint does not match the saved journal.', 409);
    await transport.assertSignedMint?.(signed, scriptForMint(prepared), submission.expiresAt);
    try { return { ...submission, broadcastStatus: await transport.broadcastMint(signed) === submission.transactionHash ? 'submitted' : 'unknown' }; }
    catch { return { ...submission, broadcastStatus: 'unknown' }; }
  }

  return {
    prepareMint, broadcastMint,
    async submitMint(prepared) {
      const submission = await prepareMint(prepared);
      return submission.signedTransaction ? broadcastMint(prepared, submission) : submission;
    },
    async reconcileMint(input, transactionHash, submission) {
      const { prepared, network } = await check(input);
      const hash = normalizeTransactionHash('aptos', transactionHash) as Hex;
      const receipt = await transport.getTransaction(hash);
      if (!receipt || receipt.type === 'pending_transaction') {
        const timestamp = unsignedInteger(network.ledgerTimestamp);
        if (submission?.transactionHash !== hash || !submission.expiresAt || !timestamp || timestamp / 1_000n <= BigInt(submission.expiresAt))
          return { transactionHash: hash, status: 'pending' };
        const oldest = versionNumber(network.oldestLedgerVersion);
        if (oldest === undefined || submission.preparedLedger === undefined || oldest > submission.preparedLedger)
          return { transactionHash: hash, status: 'verification_failed' };
        if (await transport.isNonceUsed?.(prepared.messageTransmitter, prepared.nonce))
          return { transactionHash: hash, status: 'verification_failed' };
        return { transactionHash: hash, status: 'failed' };
      }
      const observed = { transactionHash: hash, ledger: versionNumber(receipt.version) };
      if (receipt.hash?.toLowerCase() !== hash || receipt.type !== 'user_transaction')
        return { ...observed, status: 'verification_failed' };
      if (receipt.success === false) return { ...observed, status: 'failed' };
      return { ...observed, status: verifiesAptosMint(prepared, receipt) ? 'confirmed' : 'verification_failed' };
    },
  };
}

interface AptosAccountAddress { toStringLong(): string; }
interface AptosTransaction { rawTransaction: { chain_id: { chainId: number } }; }
interface AptosSigner { accountAddress: AptosAccountAddress; publicKey: unknown; }
interface AptosSignedInput { transaction: AptosTransaction; senderAuthenticator: unknown; }
interface AptosSdk {
  AptosConfig: new (options: { network: 'testnet'; fullnode: string }) => unknown;
  Aptos: new (config: unknown) => { transaction: {
    build: { simple(input: {
      sender: AptosAccountAddress;
      data: { bytecode: Uint8Array; functionArguments: unknown[]; typeArguments: [] };
      options: { expireTimestamp: number };
    }): Promise<AptosTransaction> };
    sign(input: { signer: AptosSigner; transaction: AptosTransaction }): unknown;
    simulate: { simple(input: { signerPublicKey: unknown; transaction: AptosTransaction }): Promise<readonly { success: boolean }[]> };
  } };
  Account: { fromPrivateKey(options: { privateKey: unknown; legacy: true }): AptosSigner };
  Ed25519PrivateKey: new (value: Uint8Array) => unknown;
  MoveVector: { U8(value: Uint8Array): unknown };
  generateSignedTransaction(input: AptosSignedInput): Uint8Array;
  generateUserTransactionHash(input: AptosSignedInput): string;
}

function aptosSdkTransport(settings: AptosMintSettings): AptosMintTransport {
  const signer = createAptosWireSigner(settings.privateKey);
  const api = new URL(settings.rpcUrl);
  api.pathname = api.pathname === '/' ? '/v1/' : `${api.pathname.replace(/\/+$/, '')}/`;
  const fullnode = api.href.replace(/\/$/, '');
  const packageName = '@aptos-labs/ts-sdk';
  let tools: Promise<{ sdk: AptosSdk; account: AptosSigner; client: InstanceType<AptosSdk['Aptos']> } | undefined> | undefined;

  function loadTools() {
    tools ??= import(packageName).then((sdk: AptosSdk) => ({
      sdk, account: sdk.Account.fromPrivateKey({ privateKey: new sdk.Ed25519PrivateKey(Buffer.from(settings.privateKey.slice(2), 'hex')), legacy: true }),
      client: new sdk.Aptos(new sdk.AptosConfig({ network: 'testnet', fullnode })),
    })).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ERR_MODULE_NOT_FOUND') return undefined;
      throw new CctpError('CCTP_APTOS_SDK_UNAVAILABLE', 'The Aptos signing SDK is unavailable.', 503);
    });
    return tools;
  }

  async function request(path: string, init?: RequestInit, allowNotFound = false): Promise<unknown> {
    const result = await fetch(new URL(path, api), {
      ...init, headers: { accept: 'application/json', ...init?.headers }, redirect: 'error', signal: AbortSignal.timeout(12_000),
    });
    if (allowNotFound && result.status === 404) return undefined;
    if (!result.ok) throw new CctpError('CCTP_APTOS_RPC_UNAVAILABLE', 'The Aptos Testnet RPC did not accept the request.', 503);
    return result.json();
  }

  function sdkScript(sdk: AptosSdk, script: CctpAptosScript) {
    return {
      bytecode: Buffer.from(script.bytecode.slice(2), 'hex'), typeArguments: [] as [],
      functionArguments: script.functionArguments.map(arg => sdk.MoveVector.U8(Buffer.from(arg.value.slice(2), 'hex'))),
    };
  }

  function bcsBody(signed: Hex) {
    return { method: 'POST', body: new Uint8Array(Buffer.from(signed.slice(2), 'hex')),
      headers: { 'content-type': 'application/x.aptos.signed_transaction+bcs' } };
  }

  async function relayAccount() {
    const account = await request(`accounts/${signer.address}`) as { sequence_number: string; authentication_key: string };
    const sequence = unsignedInteger(account.sequence_number);
    if (!sameAddress(account.authentication_key, signer.address) || sequence === undefined)
      throw new CctpError('CCTP_APTOS_RELAY_ACCOUNT', 'The configured Aptos signer does not control the relay account.', 503);
    return sequence;
  }

  async function signWithoutSdk(script: CctpAptosScript, expiresAt: number) {
    const [sequence, gas] = await Promise.all([
      relayAccount(), request('estimate_gas_price') as Promise<{ gas_estimate: unknown }>,
    ]);
    const gasPrice = unsignedInteger(gas.gas_estimate);
    if (!gasPrice) throw new CctpError('CCTP_APTOS_RPC_UNAVAILABLE', 'Aptos did not return a gas estimate.', 503);
    const { simulation, signed } = signer.signMint(script, sequence, gasPrice, expiresAt);
    const outcome = await request('transactions/simulate', bcsBody(simulation)) as { success?: boolean }[];
    if (outcome[0]?.success !== true) throw new CctpError('CCTP_APTOS_MINT_SIMULATION', 'Aptos could not simulate the CCTP mint.', 503);
    return { signedTransaction: signed, expiresAt };
  }

  return {
    async getNetwork() {
      const result = await request('') as { chain_id: number; ledger_timestamp: string; ledger_version: string; oldest_ledger_version: string };
      return { chainId: result.chain_id, ledgerTimestamp: result.ledger_timestamp,
        ledgerVersion: result.ledger_version, oldestLedgerVersion: result.oldest_ledger_version };
    },
    async signMint(script) {
      const expireTimestamp = Math.floor(Date.now() / 1_000) + APTOS_TRANSACTION_TTL_SECONDS;
      const loaded = await loadTools();
      if (!loaded) return signWithoutSdk(script, expireTimestamp * 1_000);
      const { sdk, account, client } = loaded;
      const transaction = await client.transaction.build.simple({ sender: account.accountAddress, data: sdkScript(sdk, script), options: { expireTimestamp } });
      if (transaction.rawTransaction.chain_id.chainId !== APTOS_TESTNET_CHAIN_ID)
        throw new CctpError('CCTP_WRONG_NETWORK', 'The Aptos SDK prepared a transaction for a different network.', 503);
      const simulation = await client.transaction.simulate.simple({ signerPublicKey: account.publicKey, transaction });
      if (simulation[0]?.success !== true) throw new CctpError('CCTP_APTOS_MINT_SIMULATION', 'Aptos could not simulate the CCTP mint.', 503);
      const input = { transaction, senderAuthenticator: client.transaction.sign({ signer: account, transaction }) };
      const signedTransaction = asHex(sdk.generateSignedTransaction(input));
      if (sdk.generateUserTransactionHash(input) !== hashAptosSignedTransaction(signedTransaction))
        throw new CctpError('CCTP_MINT_JOURNAL_INVALID', 'The Aptos SDK returned inconsistent signed transaction evidence.', 503);
      return { signedTransaction, expiresAt: expireTimestamp * 1_000 };
    },
    async assertSignedMint(signed, script, expiresAt) {
      if (!signer.verifies(signed, script, expiresAt))
        throw new CctpError('CCTP_MINT_JOURNAL_INVALID', 'The saved Aptos mint signature or receive script is invalid.', 409);
    },
    async broadcastMint(signedTransaction) {
      const receipt = await request('transactions', bcsBody(signedTransaction)) as { hash: string };
      return normalizeTransactionHash('aptos', receipt.hash);
    },
    async getTransaction(hash) {
      return await request(`transactions/by_hash/${hash}`, undefined, true) as AptosMintReceipt | undefined;
    },
    async isNonceUsed(transmitter, nonce) {
      const result = await request('view', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ function: `${transmitter}::message_transmitter::is_nonce_used`, type_arguments: [], arguments: [BigInt(nonce).toString()] }) });
      if (!Array.isArray(result) || result.length !== 1 || typeof result[0] !== 'boolean')
        throw new CctpError('CCTP_APTOS_RPC_UNAVAILABLE', 'Aptos did not return the CCTP nonce state.', 503);
      return result[0];
    },
    async findMintReceipts() {
      const sequence = await relayAccount();
      const start = sequence > 32n ? sequence - 32n : 0n;
      return await request(`accounts/${signer.address}/transactions?start=${start}&limit=32`) as AptosMintReceipt[];
    },
  };
}
