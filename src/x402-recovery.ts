import { Address, FeeBumpTransaction, rpc, scValToNative, Transaction, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { MAX_UNITS, NETWORK_PASSPHRASE, recipientAddress, USDC_CONTRACT, USDC_ISSUER, type Payment, type X402RecoveryCursor } from './domain.js';
import { verifiesX402Transfer } from './stellar-xdr.js';

const LOOKBACK_LEDGERS = 512;
const MAX_PAGES = 3;
const MAX_RECEIPTS = 12;
const transactionHash = /^[0-9a-f]{64}$/;

export type X402RecoveryRpc = Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getTransaction'>;

export interface X402RecoveredReceipt {
  transactionHash: string;
  payer: string;
  ledger: number;
}

export function receiptContractEvents(receipt: rpc.Api.GetSuccessfulTransactionResponse) {
  const { resultMetaXdr: meta } = receipt;
  if (meta.type === 'v4') return meta.value.operations.flatMap(operation => operation.events);
  if (meta.type === 'v3') return meta.value.sorobanMeta?.events ?? [];
  return receipt.events.contractEventsXdr.flat();
}

function readAuthorization(transaction: string) {
  try {
    const proof = new Transaction(transaction, NETWORK_PASSPHRASE);
    const [operation] = proof.operations;
    if (proof.operations.length !== 1 || proof.signatures.length || operation?.type !== 'invokeHostFunction' ||
        operation.func.type !== 'hostFunctionTypeInvokeContract' || operation.auth?.length !== 1) return undefined;
    const { args, contractAddress, functionName } = operation.func.value;
    const [from, to, amount] = args;
    if (args.length !== 3 || !from || !to || amount?.type !== 'scvI128' || functionName.toString() !== 'transfer' ||
        Address.fromScAddress(contractAddress).toString() !== USDC_CONTRACT) return undefined;

    const sender = recipientAddress.parse(Address.fromScVal(from).toString());
    const recipient = recipientAddress.parse(Address.fromScVal(to).toString());
    const value = scValToNative(amount);
    if (typeof value !== 'bigint' || value <= 0n || value > MAX_UNITS) return undefined;
    const entry = operation.auth[0]!;
    const { credentials, rootInvocation } = entry;
    if (credentials.type !== 'sorobanCredentialsAddress' && credentials.type !== 'sorobanCredentialsAddressV2') return undefined;
    const { address, signature, signatureExpirationLedger } = credentials.value;
    if (Address.fromScAddress(address).toString() !== sender || signature.type === 'scvVoid' ||
        (signature.type === 'scvVec' && !signature.value?.length) || !signatureExpirationLedger ||
        rootInvocation.subInvocations.length || rootInvocation.function.type !== 'sorobanAuthorizedFunctionTypeContractFn' ||
        !Buffer.from(rootInvocation.function.value.toXdr()).equals(operation.func.value.toXdr())) return undefined;

    return {
      fields: { vaultId: sender, recipient, amountUnits: value.toString() }, signatureExpirationLedger,
      entry: entry.toXdr('base64'), operation: operation.func.toXdr('base64'),
      topics: [xdr.ScVal.scvSymbol('transfer'), from, to, xdr.ScVal.scvString('USDC:' + USDC_ISSUER)].map(topic => topic.toXdr('base64')),
    };
  } catch {
    return undefined;
  }
}

type Authorization = NonNullable<ReturnType<typeof readAuthorization>>;

function confirms(result: rpc.Api.GetTransactionResponse, hash: string, ledger: number, authorization: Authorization) {
  if (result.status !== rpc.Api.GetTransactionStatus.SUCCESS || result.txHash !== hash || result.ledger !== ledger) return false;
  try {
    const envelope = TransactionBuilder.fromXdr(result.envelopeXdr, NETWORK_PASSPHRASE);
    if (Buffer.from(envelope.hash()).toString('hex') !== hash) return false;
    const feeBump = envelope instanceof FeeBumpTransaction;
    const outcome = result.resultXdr.result;
    if (feeBump !== result.feeBump || (feeBump
      ? outcome.type !== 'txFeeBumpInnerSuccess' || outcome.value.result.result.type !== 'txSuccess'
      : outcome.type !== 'txSuccess')) return false;

    const transaction = feeBump ? envelope.innerTransaction : envelope;
    const [operation] = transaction.operations;
    return transaction.operations.length === 1 && operation?.type === 'invokeHostFunction' &&
      operation.func.toXdr('base64') === authorization.operation && operation.auth?.length === 1 &&
      operation.auth[0]?.toXdr('base64') === authorization.entry &&
      verifiesX402Transfer(receiptContractEvents(result), authorization.fields);
  } catch {
    return false;
  }
}

export function verifiesX402Receipt(
  result: rpc.Api.GetTransactionResponse,
  hash: string,
  payment: Pick<Payment, 'vaultId' | 'recipient' | 'amountUnits' | 'x402Authorization'>,
): boolean {
  const saved = payment.x402Authorization;
  if (!saved || result.status !== rpc.Api.GetTransactionStatus.SUCCESS) return false;
  const proof = readAuthorization(saved.transaction);
  if (!proof || proof.entry !== saved.authEntry || proof.fields.vaultId !== payment.vaultId ||
      proof.fields.recipient !== payment.recipient || proof.fields.amountUnits !== payment.amountUnits ||
      !Number.isSafeInteger(result.ledger) || result.ledger < (saved.preparedLedger ?? 1) || result.ledger > proof.signatureExpirationLedger)
    return false;
  return confirms(result, hash, result.ledger, proof);
}

function matchingEvent(event: rpc.Api.EventResponse, authorization: Authorization) {
  return event.type === 'contract' && event.contractId?.contractId() === USDC_CONTRACT &&
    event.value.type === 'scvI128' && scValToNative(event.value) === BigInt(authorization.fields.amountUnits) &&
    event.topic.length === authorization.topics.length &&
    event.topic.every((topic, index) => topic.toXdr('base64') === authorization.topics[index]);
}

type ReceiptQuery = { transaction: string; preparedLedger?: number };
const lookupUnavailable = () => new Error('Stellar x402 receipt lookup was unavailable.');

export async function scanX402Receipts(
  server: X402RecoveryRpc,
  input: ReceiptQuery & { continuation?: X402RecoveryCursor },
): Promise<X402RecoveredReceipt | X402RecoveryCursor | undefined> {
  const authorization = readAuthorization(input.transaction);
  if (!authorization) return undefined;
  const { sequence: latest } = await server.getLatestLedger();
  if (!Number.isSafeInteger(latest) || latest < 1 ||
      (input.preparedLedger !== undefined && (!Number.isSafeInteger(input.preparedLedger) || input.preparedLedger < 1)))
    throw new Error('Stellar did not return a valid x402 recovery ledger range.');
  const startLedger = input.continuation?.startLedger ?? input.preparedLedger ?? Math.max(1, latest - LOOKBACK_LEDGERS + 1);
  const endLedger = Math.min(latest, authorization.signatureExpirationLedger);
  if (latest < startLedger && startLedger <= authorization.signatureExpirationLedger) throw lookupUnavailable();
  if (startLedger > endLedger) return undefined;
  const filters: rpc.Api.EventFilter[] = [{ type: 'contract', contractIds: [USDC_CONTRACT], topics: [authorization.topics] }];

  const visited = new Set<string>();
  let cursor = input.continuation?.cursor;
  let unavailable = false;
  for (let page = 0; page < MAX_PAGES && visited.size < MAX_RECEIPTS; page++) {
    // Fetch only what we can inspect before advancing past the entire page.
    const limit = MAX_RECEIPTS - visited.size;
    const results = await server.getEvents(cursor ? { filters, cursor, limit } : {
      filters, startLedger, ...(endLedger < latest ? { endLedger: endLedger + 1 } : {}), limit,
    });
    if (results.events.length > limit) throw lookupUnavailable();
    unavailable ||= (!cursor && results.oldestLedger > startLedger) || results.latestLedger < endLedger;
    const candidates: rpc.Api.EventResponse[] = [];
    for (const event of results.events) {
      if (!transactionHash.test(event.txHash) || visited.has(event.txHash) || !Number.isSafeInteger(event.ledger) ||
          event.ledger < startLedger || event.ledger > endLedger || !matchingEvent(event, authorization)) continue;
      visited.add(event.txHash);
      candidates.push(event);
    }
    const inspected = await Promise.allSettled(candidates.map(async event => {
      const result = await server.getTransaction(event.txHash);
      if (result.status === rpc.Api.GetTransactionStatus.NOT_FOUND)
        throw new Error('An indexed Stellar transaction is unavailable.');
      return confirms(result, event.txHash, event.ledger, authorization)
        ? { payer: authorization.fields.vaultId, transactionHash: event.txHash, ledger: event.ledger } : undefined;
    }));
    for (const outcome of inspected) if (outcome.status === 'fulfilled' && outcome.value) return outcome.value;
    unavailable ||= inspected.some(outcome => outcome.status === 'rejected');
    const last = results.events.at(-1);
    if (!last || last.ledger > endLedger || (!results.cursor && results.events.length < limit)) {
      if (unavailable) throw lookupUnavailable();
      return undefined;
    }
    if (!results.cursor || results.cursor === cursor) throw lookupUnavailable();
    cursor = results.cursor;
  }
  if (unavailable || !cursor) throw lookupUnavailable();
  return { cursor, startLedger };
}

export async function findX402Receipt(server: X402RecoveryRpc, input: ReceiptQuery): Promise<X402RecoveredReceipt | undefined> {
  const result = await scanX402Receipts(server, input);
  if (result && 'cursor' in result) throw new Error('Stellar x402 receipt lookup is incomplete.');
  return result;
}
