import { createHash, randomBytes } from 'node:crypto';
import { Networks, StrKey } from '@stellar/stellar-sdk';
import { z } from 'zod';
import type { X402Checkout } from './x402.js';

export const NETWORK = 'stellar:testnet';
export const NETWORK_PASSPHRASE = Networks.TESTNET;
export const USDC_CONTRACT = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';
export const USDC_ISSUER = 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5';
export const MAX_UNITS = 9_223_372_036_854_775_807n;
const UNITS_PER_USDC = 10_000_000n;
const PENDING_STATUS: ReadonlySet<string> = new Set(['queued', 'evaluating', 'awaiting_finality', 'approved', 'executing', 'awaiting_settlement']);

export class AppError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export const hashText = (value: string) => '0x' + createHash('sha256').update(value, 'utf8').digest('hex');
export const secret = () => randomBytes(32).toString('base64url');
export const hash32 = z.string().regex(/^0x[0-9a-f]{64}$/);
export const accountAddress = z.string().refine(StrKey.isValidEd25519PublicKey, 'Enter a Stellar G address.');
export const vaultAddress = z.string().refine(StrKey.isValidContract, 'Enter a Soroban C address.');
export const recipientAddress = z.string().refine(value => StrKey.isValidEd25519PublicKey(value) || StrKey.isValidContract(value), 'Enter a Stellar G or C address.');
export const wellFormedText = (value: string) => !/[\uD800-\uDFFF]/u.test(value);

export function parse<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const field = issue?.path.join('.');
    const message = issue?.message ?? 'Invalid input.';
    throw new AppError('INVALID_INPUT', field ? `${field}: ${message}` : message);
  }
  return parsed.data;
}

export const amountSchema = z.string().regex(/^(?:0|[1-9][0-9]{0,11})(?:\.[0-9]{1,7})?$/, 'Use a decimal USDC amount with at most seven fractional digits.');

export function amountUnits(decimal: string): string {
  const [whole, fraction = ''] = parse(amountSchema, decimal).split('.');
  const units = BigInt(whole!) * UNITS_PER_USDC + BigInt(fraction.padEnd(7, '0'));
  if (units <= 0n || units > MAX_UNITS)
    throw new AppError('INVALID_AMOUNT', 'Enter a positive USDC amount within the Stellar limit.');
  return units.toString();
}

export function displayAmount(units: string): string {
  const value = BigInt(units);
  const whole = value / UNITS_PER_USDC;
  const fraction = (value % UNITS_PER_USDC).toString().padStart(7, '0').replace(/0+$/, '');
  return fraction ? `${whole}.${fraction}` : whole.toString();
}

const mandateSchema = z.string()
  .transform(value => value.replace(/^[\p{White_Space}\u001c-\u001f]+|[\p{White_Space}\u001c-\u001f]+$/gu, ''))
  .refine(wellFormedText, 'Use valid Unicode text.')
  .refine(value => {
    const length = Array.from(value).length;
    return length >= 8 && length <= 4000;
  }, 'Use 8 to 4,000 characters for the spending mandate.');

export const policyShape = {
  mandate: mandateSchema,
  perPayment: amountSchema,
  daily: amountSchema.optional(),
  weekly: amountSchema,
  lifetime: amountSchema,
  validUntil: z.iso.datetime({ offset: true }),
  recipients: z.array(recipientAddress).min(1).max(64).refine(recipients => new Set(recipients).size === recipients.length, 'Each recipient must be unique.'),
};

export interface OnChainPolicy {
  mandateHash: string;
  perPaymentUnits: string;
  dailyUnits?: string;
  weeklyUnits: string;
  lifetimeUnits: string;
  validUntil: number;
  recipients: string[];
}

export interface Policy extends OnChainPolicy {
  mandate: string;
}

export function parsePolicy(raw: unknown, now: number): Policy {
  const fields = parse(z.object(policyShape), raw);
  const validUntil = Math.floor(Date.parse(fields.validUntil) / 1000);
  const perPaymentUnits = amountUnits(fields.perPayment);
  const dailyUnits = fields.daily === undefined ? undefined : amountUnits(fields.daily);
  const weeklyUnits = amountUnits(fields.weekly);
  const lifetimeUnits = amountUnits(fields.lifetime);
  if (BigInt(perPaymentUnits) > BigInt(weeklyUnits) || BigInt(weeklyUnits) > BigInt(lifetimeUnits))
    throw new AppError('INVALID_BUDGET', 'The per-payment limit must be at most the weekly budget, and the weekly budget at most the lifetime budget.');
  if (dailyUnits && (BigInt(perPaymentUnits) > BigInt(dailyUnits) || BigInt(dailyUnits) > BigInt(weeklyUnits)))
    throw new AppError('INVALID_BUDGET', 'The daily budget must be between the per-payment limit and the weekly budget.');
  if (validUntil * 1000 <= now)
    throw new AppError('INVALID_EXPIRY', 'The mandate expiry must be in the future.');
  return { mandate: fields.mandate, mandateHash: hashText(fields.mandate), perPaymentUnits, weeklyUnits, lifetimeUnits,
    ...(dailyUnits ? { dailyUnits } : {}), validUntil, recipients: fields.recipients };
}

export function samePolicy(local: OnChainPolicy, remote: OnChainPolicy): boolean {
  return local.mandateHash === remote.mandateHash && local.perPaymentUnits === remote.perPaymentUnits &&
    local.dailyUnits === remote.dailyUnits && local.weeklyUnits === remote.weeklyUnits && local.lifetimeUnits === remote.lifetimeUnits &&
    local.validUntil === remote.validUntil && local.recipients.length === remote.recipients.length &&
    local.recipients.every((recipient, i) => recipient === remote.recipients[i]);
}

export interface Vault {
  id: string;
  name: string;
  owner: string;
  policy: Policy;
  policyVersion: number;
  keyDigest?: string;
  status?: 'active' | 'paused' | 'revoked';
}

export interface VaultSnapshot {
  owner: string;
  executor: string;
  token: string;
  policy: OnChainPolicy;
  policyVersion: number;
  active: boolean;
  paused: boolean;
  week: number;
  day?: number;
  dailySpent?: string;
  weeklySpent: string;
  totalSpent: string;
  balance: string;
}

export const verdictSchema = z.enum(['approved', 'rejected', 'needs_information']);
export type Verdict = z.infer<typeof verdictSchema>;
export type PaymentStatus = 'queued' | 'evaluating' | 'awaiting_finality' | 'approved' | 'executing' |
  'awaiting_settlement' | Verdict | 'expired' | 'failed' | 'settled' | 'verification_failed';

export interface StellarJournal {
  hash: string;
  signedXdr: string;
  maxTime: number;
  preparedLedger: number;
}

export interface GovernanceJournal {
  reference: string;
  rawTransaction: string;
}

export interface X402Authorization {
  transaction: string;
  authEntry: string;
  validUntil: number;
  preparedLedger?: number;
}

export interface X402RecoveryCursor {
  cursor: string;
  startLedger: number;
}

export interface Payment {
  id: string;
  vaultId: string;
  recipient: string;
  amountUnits: string;
  service: string;
  purpose: string;
  policyVersion: number;
  mandateHash: string;
  requestHash: string;
  exactRequest?: string;
  idempotencyKey: string;
  inputHash: string;
  createdAt: number;
  expiresAt: number;
  status: PaymentStatus;
  decision?: Verdict;
  reason?: string;
  genlayerHash?: string;
  transactionHash?: string;
  registration?: GovernanceJournal;
  evaluation?: GovernanceJournal;
  settlement?: StellarJournal;
  checkout?: X402Checkout;
  x402Authorization?: X402Authorization;
  x402RecoveryCursor?: X402RecoveryCursor;
  retryAt?: number;
  failures?: number;
}

export const pending = (status: PaymentStatus) => PENDING_STATUS.has(status);
export const unresolved = (payment: Payment) => pending(payment.status) || !!payment.registration || !!payment.evaluation || !!payment.settlement;
export const policyKey = (p: Pick<Payment, 'vaultId' | 'policyVersion'>) => `${p.vaultId}:${p.vaultId}:${p.policyVersion}`;

export function paymentView(payment: Payment, showReason = false) {
  const { id, vaultId, recipient, amountUnits, service, purpose, policyVersion, status, decision, genlayerHash, transactionHash, reason } = payment;
  return {
    id, vaultId, treasuryId: vaultId, agentId: vaultId, recipient, amount: displayAmount(amountUnits), amountUnits,
    service, purpose, policyVersion, status, decision, genlayerHash, transactionHash,
    createdAt: new Date(payment.createdAt).toISOString(), expiresAt: new Date(payment.expiresAt).toISOString(),
    ...(showReason && reason ? { reason } : {}),
  };
}
