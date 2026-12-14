import { keccak256, stringToHex, type Hex } from 'viem';
import { z } from 'zod';
import { cairoBytes, cairoU256, starknetMint } from './calls.js';
import type { CctpMintHandler } from './mint.js';
import { requireCctpRoute } from './registry.js';
import { createStarknetRpcTransport, STARKNET_SEPOLIA_CHAIN_ID } from './starknet-rpc.js';
import { CctpError, type CctpMintSubmission, type CctpPreparedMint, type CctpStarknetCall } from './types.js';
import { asHex, normalizeAddress, normalizeTransactionHash, STANDARD_FINALITY, STARKNET_FIELD_MODULUS } from './wire.js';

const STARKNET_DOMAIN = 25;
const MESSAGE_BODY_OFFSET = 148;
const FINALITY_OFFSET = 144;
const FEE_OFFSET = MESSAGE_BODY_OFFSET + 164;
const FEE_RESOURCES = ['l1_gas', 'l2_gas', 'l1_data_gas'] as const;
const DEFAULT_MAX_FEE_FRI = '1000000000000000000';
const MAX_JOURNAL_LENGTH = 80_000;
type StarknetMint = Extract<CctpPreparedMint, { family: 'starknet' }>;

function hexInteger(value: unknown, limit = STARKNET_FIELD_MODULUS): bigint | undefined {
  if (typeof value !== 'string' || !/^0x[0-9a-f]{1,64}$/i.test(value)) return undefined;
  const number = BigInt(value);
  return number < limit ? number : undefined;
}

const felt = z.string().refine(value => hexInteger(value) !== undefined);
const bounds = z.strictObject({
  max_amount: z.string().refine(value => hexInteger(value, 1n << 64n) !== undefined),
  max_price_per_unit: z.string().refine(value => hexInteger(value, 1n << 128n) !== undefined),
});
const signedInvoke = z.strictObject({
  type: z.literal('INVOKE'), version: z.literal('0x3'), sender_address: felt, nonce: felt,
  calldata: z.array(felt).min(4).max(1_024), signature: z.array(felt).length(2),
  resource_bounds: z.strictObject({ l1_gas: bounds, l2_gas: bounds, l1_data_gas: bounds }),
  tip: z.literal('0x0'), fee_data_availability_mode: z.literal('L1'), nonce_data_availability_mode: z.literal('L1'),
  paymaster_data: z.tuple([]), account_deployment_data: z.tuple([]),
});

export type StarknetSignedInvoke = z.infer<typeof signedInvoke>;

export interface StarknetRelaySettings {
  rpcUrl: string;
  accountAddress: string;
  privateKey: Hex;
  maxFeeFri?: string;
}

interface StarknetMintEvent {
  from_address: string;
  keys: readonly string[];
  data: readonly string[];
}

export interface StarknetMintReceipt {
  type: string;
  transaction_hash: string;
  block_number?: number;
  finality_status: string;
  execution_status: string;
  events: readonly StarknetMintEvent[];
}

export interface StarknetMintTransport {
  getChainId(): Promise<string>;
  signInvoke(call: CctpStarknetCall): Promise<unknown>;
  verifySignedInvoke(transaction: StarknetSignedInvoke): Promise<string | undefined>;
  broadcastInvoke(transaction: StarknetSignedInvoke): Promise<string>;
  getReceipt(transactionHash: string): Promise<StarknetMintReceipt | undefined>;
  getFinalizedNonce?(): Promise<string>;
  findMintHashes?(transmitter: string, nonce: Hex): Promise<readonly string[] | undefined>;
}

function starknetSelector(name: string): Hex {
  return `0x${(BigInt(keccak256(stringToHex(name))) & ((1n << 250n) - 1n)).toString(16)}`;
}

const RECEIVE_MESSAGE = starknetSelector('receive_message');
const MESSAGE_RECEIVED = starknetSelector('MessageReceived');
const MINT_AND_WITHDRAW = starknetSelector('MintAndWithdraw');

function sameFelt(value: unknown, expected: string | bigint | number): boolean {
  return hexInteger(value) === BigInt(expected);
}

function sameFelts(values: unknown, expected: readonly (string | bigint | number)[]): boolean {
  return Array.isArray(values) && values.length === expected.length && expected.every((value, index) => sameFelt(values[index], value));
}

function isEvent(event: StarknetMintEvent, contract: string, selector: Hex): boolean {
  return sameFelt(event?.from_address, contract) && sameFelt(event?.keys?.[0], selector);
}

function mintEventsMatch(prepared: StarknetMint, receipt: StarknetMintReceipt, sponsor?: string): boolean {
  const bytes = Buffer.from(prepared.message.slice(2), 'hex');
  if (!Array.isArray(receipt.events) || bytes.length < FEE_OFFSET + 32) return false;
  const finality = bytes.readUInt32BE(FINALITY_OFFSET);
  if (finality < STANDARD_FINALITY) return false;

  const fee = asHex(bytes.subarray(FEE_OFFSET, FEE_OFFSET + 32));
  const body = cairoBytes(asHex(bytes.subarray(MESSAGE_BODY_OFFSET)));
  const receivedData = [prepared.sourceDomain, ...cairoU256(prepared.expectedSender), ...body];
  const mintData = [...cairoU256(BigInt(prepared.expectedAmountUnits)), ...cairoU256(fee)];
  let minted = false;
  let matches = 0;
  for (const event of receipt.events) {
    if (isEvent(event, prepared.tokenMessenger, MINT_AND_WITHDRAW)) {
      minted = sameFelts(event.keys, [MINT_AND_WITHDRAW, prepared.expectedRecipient, prepared.token]) && sameFelts(event.data, mintData);
    } else if (isEvent(event, prepared.messageTransmitter, MESSAGE_RECEIVED)) {
      // The messenger emits MintAndWithdraw before the transmitter emits MessageReceived for the same call.
      const caller = hexInteger(event.keys?.[1]);
      if (minted && caller && (!sponsor || sameFelt(event.keys[1], sponsor)) &&
          sameFelts(event.keys, [MESSAGE_RECEIVED, caller, ...cairoU256(prepared.nonce), finality]) && sameFelts(event.data, receivedData)) matches++;
      minted = false;
    }
  }
  return matches === 1;
}

function invalidJournal() {
  return new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved Starknet mint envelope is invalid.', 409);
}

function deserializeJournal(serialized: string | undefined): unknown {
  if (!serialized || serialized.length > MAX_JOURNAL_LENGTH) throw invalidJournal();
  try { return JSON.parse(serialized); }
  catch { throw invalidJournal(); }
}

function acceptedLedger(receipt: StarknetMintReceipt): number | undefined {
  if (receipt.finality_status !== 'ACCEPTED_ON_L1' && receipt.finality_status !== 'ACCEPTED_ON_L2') return undefined;
  const block = receipt.block_number;
  return typeof block === 'number' && Number.isSafeInteger(block) && block >= 0 ? block : undefined;
}

export function createStarknetMintHandler(settings: StarknetRelaySettings,
  transport: StarknetMintTransport = createStarknetRpcTransport(settings)): CctpMintHandler {
  const route = requireCctpRoute(STARKNET_DOMAIN);
  const sponsor = normalizeAddress('starknet', settings.accountAddress).address;
  const maximumFee = settings.maxFeeFri ?? DEFAULT_MAX_FEE_FRI;
  if (!/^[1-9][0-9]{0,77}$/.test(maximumFee))
    throw new CctpError('CCTP_SPONSOR_FEE_LIMIT', 'Set a positive Starknet mint fee limit in fri.', 503);
  const feeLimit = BigInt(maximumFee);

  async function check(prepared: CctpPreparedMint): Promise<StarknetMint> {
    if (prepared.family !== 'starknet' || prepared.domain !== STARKNET_DOMAIN ||
        !sameFelt(prepared.token, route.usdc) || !sameFelt(prepared.messageTransmitter, route.messageTransmitter) ||
        !sameFelt(prepared.tokenMessenger, route.tokenMessenger) || !sameFelt(await transport.getChainId(), STARKNET_SEPOLIA_CHAIN_ID))
      throw new CctpError('CCTP_WRONG_NETWORK', 'The relayer must use the configured Starknet Sepolia network.', 503);
    return prepared;
  }

  async function verifyInvoke(value: unknown, mint: CctpStarknetCall) {
    const parsed = signedInvoke.safeParse(value);
    if (!parsed.success || !sameFelt(parsed.data.sender_address, sponsor) ||
        !sameFelts(parsed.data.calldata, [1, mint.contractAddress, RECEIVE_MESSAGE, mint.calldata.length, ...mint.calldata]))
      throw invalidJournal();

    const transaction = parsed.data;
    const fee = FEE_RESOURCES.reduce((total, resource) => {
      const { max_amount, max_price_per_unit } = transaction.resource_bounds[resource];
      return total + BigInt(max_amount) * BigInt(max_price_per_unit);
    }, 0n);
    if (fee > feeLimit) throw new CctpError('CCTP_SPONSOR_FEE_LIMIT', 'The Starknet mint fee exceeds the relay limit.', 503);
    const hash = await transport.verifySignedInvoke(transaction);
    if (!hash) throw invalidJournal();
    return { transaction, transactionHash: normalizeTransactionHash('starknet', hash) };
  }

  async function findExistingMint(prepared: StarknetMint) {
    const hashes = await transport.findMintHashes?.(prepared.messageTransmitter, prepared.nonce);
    if (!hashes) return undefined;
    const matches = [];
    for (const id of new Set(hashes.map(hash => normalizeTransactionHash('starknet', hash)))) {
      const receipt = await transport.getReceipt(id);
      if (!receipt || !sameFelt(receipt.transaction_hash, id) || receipt.type !== 'INVOKE' || receipt.execution_status !== 'SUCCEEDED') continue;
      const ledger = acceptedLedger(receipt);
      if (ledger !== undefined && mintEventsMatch(prepared, receipt)) matches.push({ transactionHash: id, ledger });
    }
    if (matches.length !== 1) throw new CctpError('CCTP_STARKNET_NONCE_USED', 'The Starknet CCTP nonce was processed and needs receipt verification.', 503);
    return matches[0];
  }

  async function prepareMint(input: CctpPreparedMint): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    const existing = await findExistingMint(prepared);
    if (existing) return { transactionHash: existing.transactionHash, broadcastStatus: 'submitted' };
    const mint = starknetMint(prepared.messageTransmitter, prepared);
    const signed = await verifyInvoke(await transport.signInvoke(mint), mint);
    return { transactionHash: signed.transactionHash, signedTransaction: JSON.stringify(signed.transaction) };
  }

  async function readJournal(prepared: StarknetMint, submission: CctpMintSubmission) {
    const mint = starknetMint(prepared.messageTransmitter, prepared);
    const signed = await verifyInvoke(deserializeJournal(submission.signedTransaction), mint);
    if (signed.transactionHash !== submission.transactionHash) throw invalidJournal();
    return signed.transaction;
  }

  async function broadcastMint(input: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    const transaction = await readJournal(prepared, submission);
    try {
      const hash = await transport.broadcastInvoke(transaction);
      return { ...submission, broadcastStatus: sameFelt(hash, submission.transactionHash) ? 'submitted' : 'unknown' };
    } catch { return { ...submission, broadcastStatus: 'unknown' }; }
  }

  async function missingInvokeStatus(prepared: StarknetMint, transactionHash: string, submission?: CctpMintSubmission) {
    if (!submission?.signedTransaction || submission.transactionHash !== transactionHash || !transport.getFinalizedNonce || !transport.findMintHashes)
      return 'pending' as const;
    const transaction = await readJournal(prepared, submission);
    const nonce = hexInteger(await transport.getFinalizedNonce());
    if (nonce === undefined) throw new CctpError('CCTP_STARKNET_RPC_UNAVAILABLE', 'Starknet did not return a final relay account nonce.', 503);
    return nonce > BigInt(transaction.nonce) ? 'failed' as const : 'pending' as const;
  }

  return {
    prepareMint, broadcastMint,
    async submitMint(prepared) {
      const submission = await prepareMint(prepared);
      return submission.signedTransaction ? broadcastMint(prepared, submission) : submission;
    },
    async reconcileMint(input, hash, submission) {
      const prepared = await check(input);
      const transactionHash = normalizeTransactionHash('starknet', hash);
      const receipt = await transport.getReceipt(transactionHash);
      if (!receipt) {
        const status = await missingInvokeStatus(prepared, transactionHash, submission);
        const existing = await findExistingMint(prepared);
        return existing ? { ...existing, status: 'confirmed' } : { transactionHash, status };
      }
      if (!sameFelt(receipt.transaction_hash, transactionHash) || receipt.type !== 'INVOKE')
        return { transactionHash, status: 'verification_failed' };
      if (receipt.finality_status === 'PRE_CONFIRMED' || receipt.finality_status === 'RECEIVED')
        return { transactionHash, status: 'pending' };
      const ledger = acceptedLedger(receipt);
      if (ledger === undefined) return { transactionHash, status: 'verification_failed' };
      if (receipt.execution_status === 'REVERTED') return { transactionHash, ledger, status: 'failed' };
      const confirmed = receipt.execution_status === 'SUCCEEDED' && mintEventsMatch(prepared, receipt, submission && !submission.signedTransaction ? undefined : sponsor);
      return { transactionHash, ledger, status: confirmed ? 'confirmed' : 'verification_failed' };
    },
  };
}
