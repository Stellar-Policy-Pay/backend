import { randomBytes } from 'node:crypto';
import {
  Account, Address, authorizeEntry, BASE_FEE, Contract, Keypair, StrKey, Transaction, TransactionBuilder,
  hash, Operation, rpc, xdr,
} from '@stellar/stellar-sdk';
import { AppError, NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, type Payment, type StellarJournal } from './domain.js';
import { address, bridgeDestinationsScVal, bytes32, decodeSnapshot, i128, policyScVal, verifiesBridgePayout, verifiesPayout } from './stellar-xdr.js';
import { STELLAR_CCTP_DOMAIN } from './bridge/registry.js';
import { passkeyConstructor, PASSKEY_WASM_HASH, preparedOwnerEntry, verifyOwnerEntry } from './stellar-sponsor.js';
import type { OwnerChain, OwnerIntent, OwnerPreparation, PasskeyChain, Settlement, StellarConfig } from './stellar-port.js';
import { x402ApprovalSignature } from './x402.js';
import { findX402Receipt, receiptContractEvents, scanX402Receipts, verifiesX402Receipt, type X402RecoveredReceipt, type X402RecoveryRpc } from './x402-recovery.js';

export { verifiesPayout } from './stellar-xdr.js';
export const PUBLIC_RPC_URL = 'https://soroban-testnet.stellar.org';
export const PUBLIC_HORIZON_URL = 'https://horizon-testnet.stellar.org';
const OWNER_TIME_LIMIT = 300;
const PAYMENT_TIME_LIMIT = 120;
const CCTP_MESSENGER = 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP';
const SPONSOR_AUTH_LEDGERS = 80;
const networkId = hash(Buffer.from(NETWORK_PASSPHRASE));
type StellarRpc = Pick<rpc.Server, 'getAccount' | 'getNetwork' | 'simulateTransaction' | 'getTransaction' | 'sendTransaction'> &
  Partial<X402RecoveryRpc>;
type Stellar = OwnerChain & Settlement & {
  passkeyChain?: PasskeyChain;
  lookupX402Receipt?(transaction: string, preparedLedger?: number): Promise<X402RecoveredReceipt | undefined>;
};

interface Options {
  rpcUrl: string;
  publicRpcUrl?: string;
  executorSecret: string;
  wasmHash: string;
  vaultV2WasmHash?: string;
  vaultV3WasmHash?: string;
  sponsorSecret?: string;
  sponsorFeeLimit?: bigint;
  now?: () => number;
}

function txHash(tx: Transaction) { return Buffer.from(tx.hash()).toString('hex'); }

export async function assertRecipientReady(recipient: string, fetcher: typeof fetch = fetch, horizonUrl = PUBLIC_HORIZON_URL) {
  if (!recipient.startsWith('G')) return;
  let response: Response;
  try {
    response = await fetcher(`${horizonUrl}/accounts/${encodeURIComponent(recipient)}`, {
      redirect: 'error', signal: AbortSignal.timeout(8_000), headers: { accept: 'application/json' },
    });
  } catch {
    throw new AppError('RECIPIENT_CHECK_UNAVAILABLE', 'Stellar account readiness could not be checked. Retry shortly.', 503);
  }
  if (response.status === 404)
    throw new AppError('RECIPIENT_NOT_FUNDED', `Recipient ${recipient} does not exist on Stellar Testnet. Fund it with testnet XLM and add a Circle USDC trustline before retrying.`, 409);
  if (!response.ok)
    throw new AppError('RECIPIENT_CHECK_UNAVAILABLE', 'Stellar account readiness could not be checked. Retry shortly.', 503);
  let account: { balances?: Array<{ asset_code?: string; asset_issuer?: string; is_authorized?: boolean }> };
  try { account = await response.json() as typeof account; }
  catch { throw new AppError('RECIPIENT_CHECK_UNAVAILABLE', 'Stellar returned an invalid account record. Retry shortly.', 503); }
  const trustline = account.balances?.find(balance => balance.asset_code === 'USDC' && balance.asset_issuer === USDC_ISSUER);
  if (!trustline)
    throw new AppError('RECIPIENT_TRUSTLINE_MISSING', `Recipient ${recipient} has no Circle USDC trustline. Add a trustline for USDC issuer ${USDC_ISSUER} before retrying.`, 409);
  if (trustline.is_authorized === false)
    throw new AppError('RECIPIENT_NOT_AUTHORIZED', `Recipient ${recipient} is not authorized to hold this USDC asset. Ask the issuer to authorize the trustline.`, 409);
}

function buildTx(account: Account, operation: xdr.Operation, maxTime: number) {
  return new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(operation).setTimebounds(0, maxTime).build();
}

function simulationFailure(simulation: { error?: string; events?: unknown[] }): AppError {
  const diagnostic = JSON.stringify(simulation.events ?? []);
  const text = `${simulation.error ?? ''} ${diagnostic}`;
  const contractCode = /Error\(Contract,\s*#(\d+)\)/i.exec(text)?.[1] ?? /contract error.*?(\d+)/i.exec(text)?.[1];
  if (contractCode) {
    const mapped: Record<string, [string, string, number]> = {
      '2': ['VAULT_INACTIVE', 'The vault is inactive or revoked.', 409],
      '3': ['VAULT_INACTIVE', 'The vault is paused.', 409],
      '4': ['POLICY_CHANGED', 'The on-chain policy version is stale. Read the policy and retry with the current version.', 409],
      '5': ['POLICY_EXPIRED', 'The payment or mandate expiry has passed.', 409],
      '6': ['RECIPIENT_DENIED', 'The recipient is outside the mandate allowlist.', 409],
      '7': ['INVALID_AMOUNT', 'The vault rejected the CCTP amount or fee.', 409],
      '8': ['PAYMENT_LIMIT', 'The amount exceeds the per-payment limit.', 409],
      '9': ['WEEKLY_BUDGET', 'The available weekly budget is too low.', 409],
      '10': ['LIFETIME_BUDGET', 'The available lifetime budget is too low.', 409],
      '11': ['ALREADY_PAID', 'This request ID was already paid on-chain.', 409],
      '12': ['POLICY_CHANGED', 'The vault has exhausted its policy version counter.', 409],
      '13': ['DAILY_BUDGET', 'The available daily budget is too low.', 409],
      '14': ['INVALID_DESTINATION', 'The vault rejected this CCTP destination or amount precision.', 409],
      '15': ['ALREADY_BRIDGED', 'This bridge transfer identifier was already used on-chain.', 409],
      '16': ['INVALID_PAYMENT_AUTHORIZATION', 'The vault rejected the signed payment authorization.', 409],
      '17': ['DESTINATION_DENIED', 'This cross-chain destination is not in the vault policy allowlist.', 409],
    };
    const known = mapped[contractCode];
    if (known) return new AppError(known[0], known[1], known[2]);
  }
  if (/trustline|trust line|asset.*not.*found|no.*asset|missing.*asset/i.test(text))
    return new AppError('RECIPIENT_TRUSTLINE_MISSING', 'The recipient cannot hold Circle USDC yet. Add a USDC trustline before retrying.', 409);
  if (/underfunded|insufficient|balance.*low/i.test(text))
    return new AppError('INSUFFICIENT_FUNDS', 'The vault does not have enough USDC for this payment and network fee.', 409);
  if (/account.*not.*found|not funded/i.test(text))
    return new AppError('RECIPIENT_NOT_FUNDED', 'The Stellar account does not exist on Testnet.', 409);
  return new AppError('STELLAR_SIMULATION_FAILED', 'Stellar could not simulate this transaction. Check the vault state, policy version, and USDC trustline before retrying.', 409);
}

function contractId(owner: string, salt: Uint8Array) {
  const contractIdPreimage = xdr.ContractIdPreimage.contractIdPreimageFromAddress(new xdr.ContractIdPreimageFromAddress({
    address: new Address(owner).toScAddress(), salt,
  }));
  const preimage = xdr.HashIdPreimage.envelopeTypeContractId(new xdr.HashIdPreimageContractId({ networkId, contractIdPreimage }));
  return StrKey.encodeContract(hash(preimage.toXdr()));
}

function ownerOperation(owner: string, executor: string, wasmHash: Uint8Array, intent: OwnerIntent,
  setupVersion: 1 | 2 | 3): { operation: xdr.Operation; vaultId: string } {
  if (intent.type === 'setup') {
    const salt = randomBytes(32);
    const constructorArgs: xdr.ScVal[] = [
      address(owner), address(executor), address(USDC_CONTRACT), policyScVal(intent.policy),
    ];
    if (setupVersion >= 2) constructorArgs.push(address(CCTP_MESSENGER));
    if (setupVersion >= 3) constructorArgs.push(bridgeDestinationsScVal(intent.policy.destinations));
    return {
      vaultId: contractId(owner, salt),
      operation: Operation.createCustomContract({ address: new Address(owner), wasmHash, salt, constructorArgs }),
    };
  }
  const { vaultId } = intent;
  const vault = new Contract(vaultId);
  if (intent.type === 'fund')
    return { vaultId, operation: new Contract(USDC_CONTRACT).call('transfer', address(owner), address(vaultId), i128(intent.amountUnits)) };
  if (intent.type === 'withdraw') return { vaultId, operation: vault.call('withdraw', i128(intent.amountUnits)) };
  if (intent.type === 'bridge_withdraw') return { vaultId, operation: vault.call('bridge_withdraw',
    bytes32(intent.transferId), i128(intent.amountUnits), xdr.ScVal.scvU32(intent.destinationDomain), bytes32(intent.mintRecipient),
    i128(intent.maxFeeUnits), xdr.ScVal.scvU64(BigInt(intent.validUntil))) };
  const version = xdr.ScVal.scvU32(intent.expectedVersion);
  if (intent.type === 'configure') return { vaultId, operation: intent.v3
    ? vault.call('configure_v3', version, policyScVal(intent.policy), bridgeDestinationsScVal(intent.policy.destinations))
    : vault.call('configure', version, policyScVal(intent.policy)) };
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

type Receipt = { status: 'missing' | 'failed' | 'verification_failed' } |
  { status: 'no_matching_transaction' } | { status: 'confirmed'; receipt: rpc.Api.GetSuccessfulTransactionResponse };

export function createStellar(options: Options, client?: StellarRpc): Stellar {
  const { rpcUrl, executorSecret, wasmHash, now = Date.now } = options;
  const server = client ?? new rpc.Server(rpcUrl, { timeout: 12_000, allowHttp: new URL(rpcUrl).protocol === 'http:' });
  const signer = Keypair.fromSecret(executorSecret);
  const executor = signer.publicKey();
  const sponsor = options.sponsorSecret ? Keypair.fromSecret(options.sponsorSecret) : undefined;
  const sponsorFeeLimit = options.sponsorFeeLimit ?? 1_000_000_000n;
  const vaultV2 = options.vaultV2WasmHash ? Buffer.from(options.vaultV2WasmHash.replace(/^0x/, ''), 'hex') : undefined;
  const vaultV3 = options.vaultV3WasmHash ? Buffer.from(options.vaultV3WasmHash.replace(/^0x/, ''), 'hex') : undefined;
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

  async function prepare(source: string, operation: xdr.Operation, maxTime: number, authMode?: rpc.Api.SimulationAuthMode) {
    await checkNetwork();
    const raw = buildTx(await server.getAccount(source), operation, maxTime);
    const simulation = await server.simulateTransaction(raw, undefined, authMode);
    if (rpc.Api.isSimulationRestore(simulation))
      throw new AppError('STELLAR_RESTORATION_REQUIRED', 'Restore the archived Stellar ledger entries before submitting this transaction.', 409);
    if (rpc.Api.isSimulationError(simulation)) throw simulationFailure(simulation);
    if (!rpc.Api.isSimulationSuccess(simulation) || !simulation.result)
      throw new AppError('STELLAR_SIMULATION_FAILED', 'Stellar could not simulate this transaction. Check the current vault state and USDC trustlines.', 409);
    if (!authMode && simulation.result.auth.some(entry => entry.credentials.type !== 'sorobanCredentialsSourceAccount'))
      throw new AppError('ADDITIONAL_AUTH_REQUIRED', 'The Stellar operation requires authorization beyond the source wallet.', 409);
    return { tx: rpc.assembleTransaction(raw, simulation).build(), preparedLedger: simulation.latestLedger, auth: simulation.result.auth };
  }

  function sponsorJournal(tx: Transaction, key: Keypair, maxTime: number, preparedLedger: number): StellarJournal {
    if (BigInt(tx.fee) > sponsorFeeLimit)
      throw new AppError('SPONSOR_FEE_LIMIT', 'The Stellar network fee exceeds the sponsorship limit.', 503);
    tx.sign(key);
    return { hash: txHash(tx), signedXdr: tx.toXDR(), maxTime, preparedLedger };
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

  const chain: Stellar = {
    config, executor, supportsV3: Boolean(vaultV3),
    async snapshot(vaultId) { return decodeSnapshot(await invokeRead(vaultId, 'snapshot')); },
    assertRecipientReady(recipient) { return assertRecipientReady(recipient); },
    async prepareOwner(owner, intent) {
      const v2 = StrKey.isValidContract(owner);
      if (v2 && ((!vaultV2 && !vaultV3) || !sponsor))
        throw new AppError('PASSKEY_UNAVAILABLE', 'Sponsored Stellar vault actions are unavailable.', 503);
      const setupVersion: 1 | 2 | 3 = intent.type === 'setup'
        ? (vaultV3 ? 3 : vaultV2 && (v2 || intent.policy.dailyUnits) ? 2 : 1) : 1;
      const setupWasm = setupVersion === 3 ? vaultV3! : v2 ? vaultV2! : uploaded;
      const { vaultId, operation } = ownerOperation(owner, executor, setupWasm, intent, setupVersion);
      const deadline = Math.floor(now() / 1000) + OWNER_TIME_LIMIT;
      const maxTime = intent.type === 'bridge_withdraw' ? Math.min(deadline, intent.validUntil) : deadline;
      const { tx, preparedLedger, auth } = await prepare(v2 ? sponsor!.publicKey() : owner, operation, maxTime, v2 ? 'record' : undefined);
      const authEntry = v2 ? preparedOwnerEntry(auth, owner, preparedLedger + SPONSOR_AUTH_LEDGERS).toXdr('base64') : undefined;
      return { xdr: tx.toXDR(), hash: txHash(tx), vaultId, maxTime, preparedLedger, ...(authEntry ? { authEntry } : {}) };
    },
    validateOwnerSignature: readOwnerSignature,
    async signSponsoredOwner(owner, preparation, signedAuthEntry) {
      if (!sponsor || !preparation.authEntry) throw new AppError('INVALID_OWNER_AUTH', 'Prepare a passkey action first.');
      if (preparation.maxTime <= Math.floor(now() / 1000))
        throw new AppError('PREPARATION_EXPIRED', 'Prepare the transaction again. Its signing window expired.', 409);
      const auth = verifyOwnerEntry(owner, preparation.authEntry, signedAuthEntry);
      const [op] = new Transaction(preparation.xdr, NETWORK_PASSPHRASE).operations;
      if (op?.type !== 'invokeHostFunction' || op.source)
        throw new AppError('INVALID_OWNER_AUTH', 'The prepared action could not be sponsored.', 409);
      const operation = Operation.invokeHostFunction({ func: op.func, auth: [auth] });
      const { tx, preparedLedger } = await prepare(sponsor.publicKey(), operation, preparation.maxTime, 'enforce');
      const [built] = tx.operations;
      if (built?.type !== 'invokeHostFunction' || built.auth?.length !== 1 ||
          built.auth[0]?.toXdr('base64') !== auth.toXdr('base64'))
        throw new AppError('INVALID_OWNER_AUTH', 'Stellar did not preserve the signed authorization.', 409);
      return sponsorJournal(tx, sponsor, preparation.maxTime, preparedLedger);
    },
    async preparePayment(payment: Payment) {
      if (!payment.genlayerHash || payment.decision !== 'approved') throw new AppError('APPROVAL_MISSING', 'Payment needs a finalized GenLayer approval.');
      const nowSeconds = Math.floor(now() / 1000);
      const expiry = Math.floor(payment.expiresAt / 1000);
      if (expiry <= nowSeconds) throw new AppError('REQUEST_EXPIRED', 'Payment authorization expired.');
      const maxTime = Math.min(expiry, nowSeconds + PAYMENT_TIME_LIMIT);
      const crossChain = (payment.destinationDomain ?? STELLAR_CCTP_DOMAIN) !== STELLAR_CCTP_DOMAIN;
      const op = crossChain
        ? new Contract(payment.vaultId).call('bridge_pay', bytes32(payment.id), xdr.ScVal.scvU32(payment.policyVersion),
          xdr.ScVal.scvU32(payment.destinationDomain!), bytes32(payment.mintRecipient!), i128(payment.amountUnits),
          xdr.ScVal.scvU64(BigInt(expiry)), i128(payment.maxFeeUnits!), bytes32(payment.requestHash), bytes32(payment.genlayerHash))
        : new Contract(payment.vaultId).call('pay', bytes32(payment.id), xdr.ScVal.scvU32(payment.policyVersion),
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
      if (outcome.status === 'confirmed') {
        const events = receiptContractEvents(outcome.receipt);
        const verified = (payment.destinationDomain ?? STELLAR_CCTP_DOMAIN) !== STELLAR_CCTP_DOMAIN
          ? verifiesBridgePayout(events, payment) : verifiesPayout(events, payment);
        return verified ? 'settled' : 'verification_failed';
      }
      if (outcome.status === 'no_matching_transaction') {
        const replay = await invokeRead(payment.vaultId, 'is_paid', bytes32(payment.id));
        return replay.type === 'scvBool' && !replay.value ? 'failed' : 'verification_failed';
      }
      return outcome.status;
    },
  };
  const recovery = server.getEvents && server.getLatestLedger ? {
    getEvents: server.getEvents.bind(server), getLatestLedger: server.getLatestLedger.bind(server),
    getTransaction: server.getTransaction.bind(server),
  } : undefined;
  if (recovery) {
    chain.lookupX402Receipt = async (transaction, preparedLedger) => {
      await checkNetwork();
      return findX402Receipt(recovery, { transaction, preparedLedger });
    };
  }
  if (sponsor && vaultV2) {
    const deployerAddress = sponsor.publicKey();
    chain.passkeyChain = {
      deployerAddress,
      accountAddress: credentialId => contractId(deployerAddress, hash(Buffer.from(credentialId, 'base64url'))),
      async prepareAccount(credentialId, publicKey) {
        const { salt, args } = passkeyConstructor(credentialId, publicKey);
        const operation = Operation.createCustomContract({ address: new Address(deployerAddress),
          wasmHash: Buffer.from(PASSKEY_WASM_HASH, 'hex'), salt, constructorArgs: args });
        const maxTime = Math.floor(now() / 1000) + OWNER_TIME_LIMIT;
        const { tx, preparedLedger } = await prepare(deployerAddress, operation, maxTime);
        return { address: contractId(deployerAddress, salt), journal: sponsorJournal(tx, sponsor, maxTime, preparedLedger) };
      },
      send: chain.send,
      inspectOwner: chain.inspectOwner,
    };
    chain.prepareX402 = async payment => {
      if (!payment.checkout || !payment.genlayerHash || payment.decision !== 'approved')
        throw new AppError('APPROVAL_MISSING', 'Merchant settlement requires a finalized approval.');
      const time = Math.floor(now() / 1000);
      const validUntil = Math.min(Math.floor(payment.expiresAt / 1000), time + payment.checkout.requirements.maxTimeoutSeconds);
      if (validUntil <= time) throw new AppError('REQUEST_EXPIRED', 'Payment authorization expired.');
      const op = new Contract(USDC_CONTRACT).call('transfer', address(payment.vaultId), address(payment.recipient), i128(payment.amountUnits));
      const simulated = await prepare(executor, op, validUntil, 'record');
      const expires = simulated.preparedLedger + Math.max(1, Math.floor((validUntil - time) / 5));
      const unsigned = preparedOwnerEntry(simulated.auth, payment.vaultId, expires);
      const authorization = await authorizeEntry(unsigned, async (_preimage, payload) => ({
        signatureScVal: x402ApprovalSignature(payment, validUntil, payload, signer),
      }), expires, NETWORK_PASSPHRASE, payment.vaultId);
      const [template] = simulated.tx.operations;
      if (template?.type !== 'invokeHostFunction') throw new Error('Merchant transfer was not prepared.');
      const replacement = Operation.invokeHostFunction({ func: template.func, auth: [authorization] });
      const { tx } = await prepare(executor, replacement, validUntil, 'enforce');
      return { transaction: tx.toXDR(), authEntry: authorization.toXdr('base64'), validUntil, preparedLedger: simulated.preparedLedger };
    };
    chain.inspectX402 = async (payment, transactionHash) => {
      await checkNetwork();
      const result = await server.getTransaction(transactionHash);
      if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND) return 'missing';
      return verifiesX402Receipt(result, transactionHash, payment) ? 'settled' : 'verification_failed';
    };
    if (recovery) chain.recoverX402 = async payment => {
      const authorization = payment.x402Authorization;
      if (!authorization) return undefined;
      await checkNetwork();
      const found = await scanX402Receipts(recovery, { transaction: authorization.transaction,
        preparedLedger: authorization.preparedLedger, continuation: payment.x402RecoveryCursor });
      if (!found || 'cursor' in found) return found;
      return found.payer === payment.vaultId ? found.transactionHash : undefined;
    };
  }
  return chain;
}
