import { createHash } from 'node:crypto';
import { type Keypair, xdr } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { AppError, hash32, MAX_UNITS, NETWORK, recipientAddress, USDC_CONTRACT, wellFormedText, type Payment } from './domain.js';
import { bytes32 } from './stellar-xdr.js';

const HEADER_LIMIT = 16_384;

function merchantUrl(value: string) {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !url.username && !url.password && !url.hash &&
      (url.protocol === 'https:' || (url.protocol === 'http:' && local));
  } catch {
    return false;
  }
}

export const x402ResourceSchema = z.strictObject({
  url: z.string().max(2048).refine(merchantUrl, 'Use a secure merchant URL.'),
  description: z.string().max(400).refine(wellFormedText).optional(),
  mimeType: z.string().max(128).optional(),
});

export const x402RequirementsSchema = z.strictObject({
  scheme: z.literal('exact'),
  network: z.literal(NETWORK),
  asset: z.literal(USDC_CONTRACT),
  payTo: recipientAddress,
  amount: z.string().refine(units => /^[1-9][0-9]{0,18}$/.test(units) && BigInt(units) <= MAX_UNITS,
    'Use a positive integer in Stellar USDC subunits.'),
  maxTimeoutSeconds: z.number().int().min(30).max(300),
  extra: z.strictObject({ areFeesSponsored: z.literal(true) }),
});

export const x402CheckoutSchema = z.strictObject({ resource: x402ResourceSchema, requirements: x402RequirementsSchema });
export type X402Checkout = z.infer<typeof x402CheckoutSchema>;

export const x402PayloadSchema = z.object({
  x402Version: z.literal(2),
  accepted: x402RequirementsSchema,
  resource: x402ResourceSchema.optional(),
  payload: z.strictObject({ transaction: z.string().min(1).max(12_000) }),
});
export type X402PaymentPayload = z.infer<typeof x402PayloadSchema>;

export function encodeX402Header(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64');
}

export function decodeX402Header(value: string | null): unknown {
  if (!value || value.length > HEADER_LIMIT || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  try {
    const decoded = Buffer.from(value, 'base64');
    if (decoded.toString('base64').replace(/=+$/, '') !== value.replace(/=+$/, '')) return undefined;
    return JSON.parse(decoded.toString('utf8')) as unknown;
  } catch {
    return undefined;
  }
}

export function x402ApprovalSignature(
  payment: Pick<Payment, 'id' | 'policyVersion' | 'requestHash' | 'genlayerHash'>,
  validUntil: number,
  payload: Uint8Array,
  signer: Keypair,
): xdr.ScVal {
  if (!hash32.safeParse(payment.genlayerHash).success || !payment.genlayerHash)
    throw new AppError('X402_APPROVAL_MISSING', 'The finalized approval reference is missing.', 409);
  if (!hash32.safeParse(payment.id).success || !hash32.safeParse(payment.requestHash).success ||
      payload.length !== 32 || !Number.isSafeInteger(validUntil) || validUntil <= 0 ||
      !Number.isInteger(payment.policyVersion) || payment.policyVersion < 1 || payment.policyVersion > 0xffff_ffff)
    throw new AppError('X402_INVALID_PROOF', 'The Stellar payment proof is invalid.', 409);

  const version = Buffer.alloc(4);
  version.writeUInt32BE(payment.policyVersion);
  const expiry = Buffer.alloc(8);
  expiry.writeBigUInt64BE(BigInt(validUntil));
  const digest = createHash('sha256').update('SPP_X402_V1', 'ascii').update(payload)
    .update(payment.id.slice(2), 'hex').update(payment.requestHash.slice(2), 'hex')
    .update(payment.genlayerHash.slice(2), 'hex').update(version).update(expiry).digest();
  const fields = {
    decision_ref: bytes32(payment.genlayerHash),
    policy_version: xdr.ScVal.scvU32(payment.policyVersion),
    request_hash: bytes32(payment.requestHash),
    request_id: bytes32(payment.id),
    signature: xdr.ScVal.scvBytes(signer.sign(digest)),
    valid_until: xdr.ScVal.scvU64(BigInt(validUntil)),
  };
  return xdr.ScVal.scvMap(Object.entries(fields).map(([name, val]) =>
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })));
}
