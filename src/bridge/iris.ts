import type { Hex } from 'viem';
import { z } from 'zod';
import { bridgeRoutes, CCTP_REGISTRY_VERSION, requireCctpRoute } from './registry.js';
import { CctpError, type CctpIntent, type CctpIrisClient, type CctpIrisMessage, type CctpVerifiedAttestation } from './types.js';
import { asHex, normalizeTransactionHash, parseAmount, STANDARD_FINALITY, ZERO_BYTES32 } from './wire.js';

const IRIS_TESTNET = 'https://iris-api-sandbox.circle.com';
const FINALITY_OFFSET = 140;
const HEADER_LENGTH = 148;
const HOOK_OFFSET = HEADER_LENGTH + 228;
const MAX_MESSAGE_LENGTH = 16_384;
const MAX_API_CHARS = 2_000_000;
const hexWire = /^0x(?:[0-9a-f]{2})+$/i;

function bytes(value: Hex | undefined, min: number, max: number): Buffer {
  if (!value || value.length < min * 2 + 2 || value.length > max * 2 + 2 || !hexWire.test(value))
    throw new CctpError('CCTP_INVALID_ATTESTATION', 'Circle returned malformed CCTP message bytes.', 409);
  return Buffer.from(value.slice(2), 'hex');
}

function addressAt(message: Buffer, offset: number): Hex {
  return asHex(message.subarray(offset, offset + 32));
}

function amountAt(message: Buffer, offset: number): bigint {
  return BigInt(addressAt(message, offset));
}

export function validateAttestation(intent: CctpIntent, result: CctpIrisMessage): CctpVerifiedAttestation {
  if (result.status !== 'complete' || result.cctpVersion !== 2 || intent.registryVersion !== CCTP_REGISTRY_VERSION)
    throw new CctpError('CCTP_INVALID_ATTESTATION', 'A complete CCTP V2 attestation is required.', 409);

  const message = bytes(result.message, HOOK_OFFSET, MAX_MESSAGE_LENGTH);
  const attestation = bytes(result.attestation, 65, 65 * 32);
  if (attestation.length % 65 !== 0)
    throw new CctpError('CCTP_INVALID_ATTESTATION', 'Circle returned an invalid attestation length.', 409);

  const nonce = addressAt(message, 12);
  const expectedAddresses = [
    [44, intent.sender], [76, intent.recipient], [108, intent.destinationCaller],
    [HEADER_LENGTH + 4, intent.burnToken], [HEADER_LENGTH + 36, intent.mintRecipient], [HEADER_LENGTH + 100, intent.messageSender],
  ] as const;
  const amount = amountAt(message, HEADER_LENGTH + 68);
  const maxFee = amountAt(message, HEADER_LENGTH + 132);
  const fee = amountAt(message, HEADER_LENGTH + 164);
  if (message.readUInt32BE(0) !== 1 || message.readUInt32BE(HEADER_LENGTH) !== 1 || nonce === ZERO_BYTES32 ||
      message.readUInt32BE(4) !== intent.sourceDomain || message.readUInt32BE(8) !== intent.destinationDomain ||
      message.readUInt32BE(FINALITY_OFFSET) !== intent.finalityThreshold || message.readUInt32BE(FINALITY_OFFSET + 4) < STANDARD_FINALITY ||
      expectedAddresses.some(([offset, address]) => addressAt(message, offset) !== address.toLowerCase()) ||
      amount.toString() !== intent.amountUnits || maxFee.toString() !== intent.maxFeeUnits ||
      asHex(message.subarray(HOOK_OFFSET)) !== intent.hookData.toLowerCase())
    throw new CctpError('CCTP_BURN_MISMATCH', 'The CCTP message does not match the prepared transfer intent.', 409);
  if (fee > maxFee || fee >= amount)
    throw new CctpError('CCTP_FEE_MISMATCH', 'The executed CCTP fee exceeds the approved fee.', 409);

  return { intent, nonce, message: asHex(message), attestation: asHex(attestation), feeUnits: String(fee), netAmountUnits: String(amount - fee) };
}

const feesSchema = z.array(z.object({ finalityThreshold: z.number().int(), minimumFee: z.number().finite().min(0).lt(10_000) })).max(16);
const messagesSchema = z.object({ messages: z.array(z.object({
  status: z.string().min(1).max(80), cctpVersion: z.number().int().optional(),
  message: z.string().max(2 * MAX_MESSAGE_LENGTH + 2).nullable().optional(),
  attestation: z.string().max(2 * 65 * 32 + 2).nullable().optional(),
})).max(32) });

export function createIrisClient({ fetch: fetcher = globalThis.fetch }: { fetch?: typeof globalThis.fetch } = {}): CctpIrisClient {
  async function read(path: string, schema: z.ZodType, messages = false): Promise<unknown> {
    let response: Response;
    try {
      response = await fetcher(`${IRIS_TESTNET}${path}`, { headers: { accept: 'application/json' }, signal: AbortSignal.timeout(10_000), redirect: 'error' });
      if (messages && response.status === 404) return { messages: [] };
      if (!response.ok) {
        if (!messages && response.status === 400)
          throw new CctpError('CCTP_ROUTE_UNAVAILABLE', 'Circle does not currently quote this Testnet route.', 409);
        throw new CctpError('CCTP_IRIS_UNAVAILABLE', 'Circle attestation service is temporarily unavailable.', 503);
      }
      const body = await response.text();
      if (body.length > MAX_API_CHARS) throw new Error('Iris response exceeds the size limit.');
      return schema.parse(JSON.parse(body));
    } catch (error) {
      if (error instanceof CctpError) throw error;
      throw new CctpError('CCTP_IRIS_UNAVAILABLE', 'Circle did not return a valid CCTP response.', 503);
    }
  }

  return {
    async quoteStandard(sourceDomain, destinationDomain, amountUnits) {
      const { source, destination } = bridgeRoutes(sourceDomain, destinationDomain);
      const amount = parseAmount(amountUnits, source.family);
      parseAmount(amountUnits, destination.family);
      const fees = await read(`/v2/burn/USDC/fees/${sourceDomain}/${destinationDomain}`, feesSchema) as z.infer<typeof feesSchema>;
      const standard = fees.find(fee => fee.finalityThreshold === STANDARD_FINALITY);
      if (!standard) throw new CctpError('CCTP_ROUTE_UNAVAILABLE', 'Circle does not quote a Standard Transfer for this route.', 409);
      const minimumFeeBps = standard.minimumFee;
      const [coefficient, exponent = '0'] = String(minimumFeeBps).split('e');
      const [whole, fraction = ''] = coefficient!.split('.');
      const denominator = 10n ** BigInt(4 + fraction.length - Number(exponent));
      const numerator = amount * BigInt(whole + fraction);
      const fee = (numerator + denominator - 1n) / denominator;
      if (fee >= amount) throw new CctpError('CCTP_INVALID_FEE', 'Choose an amount larger than the CCTP transfer fee.');
      return { sourceDomain, destinationDomain, amountUnits, maxFeeUnits: String(fee), netAmountUnits: String(amount - fee),
        minimumFeeBps, finalityThreshold: STANDARD_FINALITY };
    },
    async getMessages(sourceDomain, transactionHash) {
      const route = requireCctpRoute(sourceDomain);
      const hash = normalizeTransactionHash(route.family, transactionHash);
      const result = await read(`/v2/messages/${sourceDomain}?transactionHash=${encodeURIComponent(hash)}`, messagesSchema, true) as z.infer<typeof messagesSchema>;
      return result.messages.map(message => ({
        status: message.status, cctpVersion: message.cctpVersion,
        message: message.message && hexWire.test(message.message) ? message.message as Hex : undefined,
        attestation: message.attestation && hexWire.test(message.attestation) ? message.attestation as Hex : undefined,
      }));
    },
  };
}

export async function resolveSourceBurn(iris: CctpIrisClient, intent: CctpIntent, transactionHash: string):
  Promise<{ status: 'pending' } | { status: 'attested'; attestation: CctpVerifiedAttestation }> {
  const messages = await iris.getMessages(intent.sourceDomain, transactionHash);
  let pending = messages.length === 0;
  const matches = new Map<Hex, CctpVerifiedAttestation>();
  for (const message of messages) {
    if (message.status === 'pending_confirmations' || message.status === 'pending') {
      pending = true;
      continue;
    }
    let candidate: CctpVerifiedAttestation;
    try { candidate = validateAttestation(intent, message); }
    catch (error) {
      if (error instanceof CctpError) continue;
      throw error;
    }
    const existing = matches.get(candidate.nonce);
    if (existing && existing.message !== candidate.message)
      throw new CctpError('CCTP_BURN_AMBIGUOUS', 'Circle returned conflicting messages for the same burn nonce.', 409);
    matches.set(candidate.nonce, candidate);
  }
  if (matches.size === 1) return { status: 'attested', attestation: [...matches.values()][0]! };
  if (matches.size > 1) throw new CctpError('CCTP_BURN_AMBIGUOUS', 'Multiple CCTP burns match the transfer intent.', 409);
  if (pending) return { status: 'pending' };
  throw new CctpError('CCTP_BURN_MISMATCH', 'The source transaction has no CCTP burn matching the transfer intent.', 409);
}
