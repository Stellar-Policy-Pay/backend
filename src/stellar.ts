import { randomBytes } from 'node:crypto';
import { Account, Address, BASE_FEE, Contract, Keypair, StrKey, Transaction, TransactionBuilder, hash, Operation, rpc, xdr } from '@stellar/stellar-sdk';
import { AppError, NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, type Payment, type StellarJournal } from './domain.js';
import { address, bytes32, decodeSnapshot, i128, policyScVal, verifiesPayout } from './stellar-xdr.js';
import type { OwnerChain, OwnerIntent, OwnerPreparation, Settlement, StellarConfig } from './stellar-port.js';

export { verifiesPayout } from './stellar-xdr.js';
export const PUBLIC_RPC_URL = 'https://soroban-testnet.stellar.org';
const OWNER_TIME_LIMIT = 300;
const PAYMENT_TIME_LIMIT = 120;
const networkId = hash(Buffer.from(NETWORK_PASSPHRASE));
type StellarRpc = Pick<rpc.Server, 'getAccount' | 'getNetwork' | 'simulateTransaction' | 'getTransaction' | 'sendTransaction'>;

interface Options {
  rpcUrl: string;
  publicRpcUrl?: string;
  executorSecret: string;
  wasmHash: string;
  now?: () => number;
}

function txHash(tx: Transaction) { return Buffer.from(tx.hash()).toString('hex'); }

function buildTx(account: Account, operation: xdr.Operation, maxTime: number) {
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(operation).setTimebounds(0, maxTime).build();
}

function contractId(owner: string, salt: Uint8Array) {
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address: new Address(owner).toScAddress(), salt,
  }));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage }));
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

function ownerOperation(owner: string, executor: string, wasmHash: Uint8Array, intent: OwnerIntent): { operation: xdr.Operation; vaultId: string } {
  if (intent.type === 'setup') {
    const salt = randomBytes(32);
    return {
      vaultId: contractId(owner, salt),
      operation: Operation.createCustomContract({ address: new Address(owner), wasmHash, salt,
        constructorArgs: [address(owner), address(executor), address(USDC_CONTRACT), policyScVal(intent.policy)] }),
    };
  }
  const { vaultId } = intent;
  const vault = new Contract(vaultId);
  if (intent.type === 'fund')
    return { vaultId, operation: new Contract(USDC_CONTRACT).call('transfer', address(owner), address(vaultId), i128(intent.amountUnits)) };
  if (intent.type === 'withdraw') return { vaultId, operation: vault.call('withdraw', i128(intent.amountUnits)) };
  const version = xdr.ScVal.scvU32(intent.expectedVersion);
  if (intent.type === 'configure') return { vaultId, operation: vault.call('configure', version, policyScVal(intent.policy)) };
  if (intent.type === 'rotate_executor') return { vaultId, operation: vault.call('rotate_executor', version, address(intent.executor)) };
  return { vaultId, operation: vault.call(intent.type, version) };
}

function readOwnerSignature(owner: string, preparation: OwnerPreparation, signedXdr: string): StellarJournal {
  let tx: Transaction;
  try { tx = new Transaction(signedXdr, NETWORK_PASSPHRASE); }
  catch { throw new AppError('INVALID_SIGNED_XDR', 'Provide a valid Stellar Testnet transaction envelope.'); }
  const digest = txHash(tx);
  if (tx.source !== owner || digest !== preparation.hash)
    throw new AppError('SIGNED_XDR_CHANGED', 'The signed envelope does not match the prepared transaction.', 409);
  const key = Keypair.fromPublicKey(owner);
  const hint = Buffer.from(key.signatureHint());
  if (!tx.signatures.some(item => hint.equals(item.hint.value) && key.verify(tx.hash(), item.signature.value)))
    throw new AppError('INVALID_OWNER_SIGNATURE', 'Sign the prepared transaction with the owner wallet.');
  return { hash: digest, signedXdr: tx.toXDR(), maxTime: preparation.maxTime, preparedLedger: preparation.preparedLedger };
}

function receiptEvents(receipt: rpc.Api.GetSuccessfulTransactionResponse) {
  const { resultMetaXdr: meta } = receipt;
  if (meta.type === 'v4') return meta.value.operations.flatMap(operation => operation.events);
  if (meta.type === 'v3') return meta.value.sorobanMeta?.events ?? [];
  return receipt.events.contractEventsXdr.flat();
}

type Receipt = { status: 'missing' | 'failed' | 'verification_failed' } |
  { status: 'no_matching_transaction' } | { status: 'confirmed'; receipt: rpc.Api.GetSuccessfulTransactionResponse };

export function createStellar(options: Options, client?: StellarRpc): OwnerChain & Settlement {
  const { rpcUrl, executorSecret, wasmHash, now = Date.now } = options;
  const server = client ?? new rpc.Server(rpcUrl, { timeout: 12_000, allowHttp: new URL(rpcUrl).protocol === 'http:' });
  const signer = Keypair.fromSecret(executorSecret);
  const executor = signer.publicKey();
  if (!/^(?:0x)?[0-9a-fA-F]{64}$/.test(wasmHash)) throw new Error('SPP_TREASURY_WASM_HASH must be a 32-byte hex hash.');
  const uploaded = Buffer.from(wasmHash.replace(/^0x/, ''), 'hex');
  const config: StellarConfig = { network: NETWORK, networkPassphrase: NETWORK_PASSPHRASE, rpcUrl: options.publicRpcUrl || PUBLIC_RPC_URL,
    usdcIssuer: USDC_ISSUER, usdcContract: USDC_CONTRACT, executor };
  let networkCheck: Promise<void> | undefined;
  const checkNetwork = () => networkCheck ??= server.getNetwork().then(info => {
    if (info.passphrase !== NETWORK_PASSPHRASE) throw new Error('Stellar RPC must use the Testnet network.');
  }).catch((error: unknown) => { networkCheck = undefined; throw error; });

  async function invokeRead(vaultId: string, method: string, ...args: xdr.ScVal[]) {
    await checkNetwork();
    const operation = new Contract(vaultId).call(method, ...args);
    const tx = buildTx(new Account(executor, '0'), operation, Math.floor(now() / 1000) + PAYMENT_TIME_LIMIT);
    const simulation = await server.simulateTransaction(tx);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result)
      throw new AppError('STELLAR_READ_UNAVAILABLE', 'Stellar did not return the vault data.', 503);
    return simulation.result.retval;
  }

  async function prepare(source: string, operation: xdr.Operation, maxTime: number) {
    await checkNetwork();
    const raw = buildTx(await server.getAccount(source), operation, maxTime);
    const simulation = await server.simulateTransaction(raw);
    if (rpc.Api.isSimulationRestore(simulation))
      throw new AppError('STELLAR_RESTORATION_REQUIRED', 'Restore the archived Stellar ledger entries before submitting this transaction.', 409);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result)
      throw new AppError('STELLAR_SIMULATION_FAILED', 'Stellar could not simulate this transaction. Check the current vault state and USDC trustlines.', 409);
    if (simulation.result.auth.some(entry => entry.credentials.type !== 'sorobanCredentialsSourceAccount'))
      throw new AppError('ADDITIONAL_AUTH_REQUIRED', 'The Stellar operation requires authorization beyond the source wallet.', 409);
    return { tx: rpc.assembleTransaction(raw, simulation).build(), preparedLedger: simulation.latestLedger };
  }

  async function inspect(journal: StellarJournal): Promise<Receipt> {
    await checkNetwork();
    const result = await server.getTransaction(journal.hash);
    if (result.txHash !== journal.hash) return { status: 'verification_failed' };
    if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) {
      // Stellar RPC sends the close time as a decimal string despite the SDK response type.
      const latestClose = Number(result.latestLedgerCloseTime);
      if (!Number.isSafeInteger(latestClose) || latestClose <= 0 || !Number.isSafeInteger(result.oldestLedger) || result.oldestLedger <= 0)
        throw new AppError('STELLAR_HISTORY_UNAVAILABLE', 'Stellar did not return the ledger history needed to reconcile this transaction.', 503);
      if (latestClose <= journal.maxTime) return { status: 'missing' };
      if (result.oldestLedger > journal.preparedLedger + 1) return { status: 'verification_failed' };
      return { status: 'no_matching_transaction' };
    }
    try {
      if (result.feeBump || txHash(new Transaction(result.envelopeXdr, NETWORK_PASSPHRASE)) !== journal.hash)
        return { status: 'verification_failed' };
    } catch { return { status: 'verification_failed' }; }
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS && result.resultXdr.result.type !== 'txSuccess')
      return { status: 'verification_failed' };
    return result.status === rpc.Api.GetTransactionStatus.SUCCESS ? { status: 'confirmed', receipt: result } : { status: 'failed' };
  }

  return {
    config, executor,
    async snapshot(vaultId) { return decodeSnapshot(await invokeRead(vaultId, 'snapshot')); },
    async prepareOwner(owner, intent) {
      const { vaultId, operation } = ownerOperation(owner, executor, uploaded, intent);
      const maxTime = Math.floor(now() / 1000) + OWNER_TIME_LIMIT;
      const { tx, preparedLedger } = await prepare(owner, operation, maxTime);
      return { xdr: tx.toXDR(), hash: txHash(tx), vaultId, maxTime, preparedLedger };
    },
    validateOwnerSignature: readOwnerSignature,
    async preparePayment(payment: Payment) {
      if (!payment.genlayerHash || payment.decision !== 'approved') throw new AppError('APPROVAL_MISSING', 'Payment needs a finalized GenLayer approval.');
      const nowSeconds = Math.floor(now() / 1000);
      const expiry = Math.floor(payment.expiresAt / 1000);
      if (expiry <= nowSeconds) throw new AppError('REQUEST_EXPIRED', 'Payment authorization expired.');
      const maxTime = Math.min(expiry, nowSeconds + PAYMENT_TIME_LIMIT);
      const op = new Contract(payment.vaultId).call('pay', bytes32(payment.id), xdr.ScVal.scvU32(payment.policyVersion),
        address(payment.recipient), i128(payment.amountUnits), xdr.ScVal.scvU64(BigInt(expiry)), bytes32(payment.requestHash), bytes32(payment.genlayerHash));
      const { tx, preparedLedger } = await prepare(executor, op, maxTime);
      tx.sign(signer);
      return { hash: txHash(tx), signedXdr: tx.toXDR(), maxTime, preparedLedger };
    },
    async send(journal) {
      await checkNetwork();
      const tx = new Transaction(journal.signedXdr, NETWORK_PASSPHRASE);
      if (txHash(tx) !== journal.hash) throw new Error('The saved Stellar envelope does not match its transaction hash.');
      const result = await server.sendTransaction(tx);
      if (result.hash !== journal.hash || (result.status !== 'PENDING' && result.status !== 'DUPLICATE'))
        throw new Error('Stellar has not accepted the saved envelope.');
    },
    async inspectOwner(journal) {
      const outcome = await inspect(journal);
      return outcome.status === 'no_matching_transaction' ? 'failed' : outcome.status;
    },
    async inspectPayment(payment, journal) {
      const outcome = await inspect(journal);
      if (outcome.status === 'confirmed') return verifiesPayout(receiptEvents(outcome.receipt), payment) ? 'settled' : 'verification_failed';
      if (outcome.status === 'no_matching_transaction') {
        const replay = await invokeRead(payment.vaultId, 'is_paid', bytes32(payment.id));
        return replay.type === 'scvBool' && !replay.value ? 'failed' : 'verification_failed';
      }
      return outcome.status;
    },
  };
}
