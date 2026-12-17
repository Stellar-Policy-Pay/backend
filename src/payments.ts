import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import {
  AppError, NETWORK, USDC_CONTRACT, amountSchema, amountUnits, displayAmount, hash32, hashText, parse, paymentView, pending,
  recipientAddress, sameDestinations, samePolicy, secret, wellFormedText,
  type CrossChainDestination, type Payment, type Policy, type Vault, type VaultSnapshot,
} from './domain.js';
import { CCTP_TESTNET_ROUTES, STELLAR_CCTP_DOMAIN, resolveCctpRoute } from './bridge/registry.js';
import { normalizeDestinationRecipient } from './bridge/intent.js';
import type { CctpQuote } from './bridge/types.js';
import type { Settlement } from './stellar-port.js';
import { assertStorageCapacity, prune, type AtomicStore, type State } from './store.js';
import { x402CheckoutSchema, type X402Checkout } from './x402.js';
import type { BridgeTransfers } from './bridge-service.js';

// Admission reservations and canonical bindings adapted from AgentPay, MIT, Copyright 2026 AgentPay contributors.
const REQUEST_AGE = 60 * 60 * 1000;
const KEY_LIFETIME_MS = 30 * 24 * 60 * 60 * 1000;
const idempotencyKeySchema = z.string().trim().min(1).max(128);
const addressText = z.string().trim().min(1).max(200).refine(wellFormedText, 'Use valid Unicode text.');
const textField = z.string().trim().min(1).max(2000).refine(wellFormedText, 'Use valid Unicode text.');
const chainSelector = z.union([z.string().trim().min(1).max(80), z.number().int().nonnegative()]);

export function validatePaymentRecipientChain(fields: {
  recipient?: string; destination_address?: string; destinationAddress?: string;
  destination_chain?: string | number; destination_chain_id?: string | number; destinationChainId?: string | number;
}, ctx: z.RefinementCtx) {
  const recipient = fields.recipient ?? fields.destination_address ?? fields.destinationAddress;
  if (!recipient) {
    ctx.addIssue({ code: 'custom', path: ['recipient'], message: 'A recipient or destination address is required.' });
    return;
  }
  const chain = fields.destination_chain ?? fields.destination_chain_id ?? fields.destinationChainId;
  if (chain === undefined || chain === null || (typeof chain === 'string' && chain.trim().toLowerCase() === 'stellar')) {
    if (!recipientAddress.safeParse(recipient).success)
      ctx.addIssue({ code: 'custom', path: ['recipient'], message: 'Enter a Stellar G or C address when paying on Stellar.' });
    return;
  }
  const route = resolveCctpRoute(chain);
  if (!route) {
    ctx.addIssue({ code: 'custom', path: ['destination_chain'], message: `Unknown CCTP testnet chain "${String(chain)}".` });
    return;
  }
  if (route.domain === STELLAR_CCTP_DOMAIN) {
    if (!recipientAddress.safeParse(recipient).success)
      ctx.addIssue({ code: 'custom', path: ['recipient'], message: 'Enter a Stellar G or C address when paying on Stellar.' });
    return;
  }
  try { normalizeDestinationRecipient(route.domain, recipient); }
  catch { ctx.addIssue({ code: 'custom', path: ['recipient'], message: `Enter a valid ${route.label} address for the ${route.slug} destination.` }); }
}

export const paymentRequestBaseSchema = z.strictObject({
  recipient: addressText.optional(),
  destination_address: addressText.optional(),
  destinationAddress: addressText.optional(),
  amount: amountSchema,
  service: textField.optional(),
  category: textField.optional(),
  purpose: textField.optional(),
  justification: textField.optional(),
  evidence: z.string().max(10_000).refine(wellFormedText, 'Use valid Unicode text.').optional(),
  idempotencyKey: idempotencyKeySchema.optional(),
  idempotency_key: idempotencyKeySchema.optional(),
  destination_chain: chainSelector.optional(),
  destination_chain_id: chainSelector.optional(),
  destinationChainId: chainSelector.optional(),
});
export const paymentRequestSchema = paymentRequestBaseSchema.superRefine(validatePaymentRecipientChain);
const x402RequestSchema = paymentRequestBaseSchema.omit({
  recipient: true, destination_address: true, destinationAddress: true, amount: true,
  destination_chain: true, destination_chain_id: true, destinationChainId: true,
}).extend({ checkout: x402CheckoutSchema });
const receiptSchema = z.strictObject({ transactionHash: z.string().regex(/^[a-f0-9]{64}$/) });
const preflightSchema = z.strictObject({
  recipient: addressText.optional(),
  destination_address: addressText.optional(),
  destinationAddress: addressText.optional(),
  amount: amountSchema,
  destination_chain: chainSelector.optional(),
  destination_chain_id: chainSelector.optional(),
  destinationChainId: chainSelector.optional(),
}).superRefine(validatePaymentRecipientChain);

export interface PaymentsOptions {
  bridge?: BridgeTransfers;
  keySecret?: string;
}

interface NormalizedRequest {
  recipient: string;
  amount: string;
  units: string;
  service: string;
  purpose: string;
  evidence: string;
  idempotencyKey: string;
  destination?: CrossChainDestination;
}

interface KeyBinding {
  type: 'signed' | 'legacy';
  issuedAt?: number;
  expiresAt?: number;
  policyVersion: number;
}

interface SignedPayload {
  v: 1;
  agentId: string;
  treasuryId: string;
  settlementChain: string;
  token: string;
  policyVersion: number;
  issuedAt: number;
  expiresAt: number;
  jti?: string;
}

export function ownedVault(state: State, owner: string, vaultId: string): Vault {
  const vault = state.vaults.find(entry => entry.id === vaultId && entry.owner === owner);
  if (!vault) throw new AppError('VAULT_NOT_FOUND', 'This agent vault was not found.', 404);
  return vault;
}

export function assertVaultIdentity(vault: Vault, snapshot: VaultSnapshot) {
  if (snapshot.owner !== vault.owner || snapshot.token !== USDC_CONTRACT)
    throw new AppError('VAULT_MISMATCH', 'The Stellar vault does not match this owner and asset.', 409);
}

export function assertPaymentAuthority(vault: Vault, snapshot: VaultSnapshot, executor: string, now: number) {
  assertVaultIdentity(vault, snapshot);
  if (!snapshot.active || snapshot.paused || vault.status === 'paused' || vault.status === 'revoked')
    throw new AppError('VAULT_INACTIVE', 'The Stellar vault is paused or revoked.', 409);
  if (snapshot.executor !== executor)
    throw new AppError('EXECUTOR_CHANGED', 'The configured executor no longer controls this vault.', 409);
  if (snapshot.policyVersion !== vault.policyVersion || !samePolicy(snapshot.policy, vault.policy) ||
      !sameDestinations(vault.policy.destinations, snapshot.bridgeDestinations))
    throw new AppError('POLICY_CHANGED', 'The on-chain mandate no longer matches this policy.', 409);
  if (vault.policy.validUntil * 1000 <= now)
    throw new AppError('POLICY_EXPIRED', 'The mandate has expired.', 409);
}

export function assertLimits(vaultId: string, snapshot: VaultSnapshot, recipient: string, units: string, payments: Payment[],
  destination?: Pick<CrossChainDestination, 'domain' | 'bytes32'>) {
  const value = BigInt(units);
  const { policy } = snapshot;
  const reserved = payments.reduce((total, payment) => total + BigInt(payment.amountUnits), 0n);
  const spent = BigInt(snapshot.weeklySpent);
  if (destination) {
    if (!snapshot.bridgeDestinations?.some(entry => entry.domain === destination.domain &&
        entry.recipient.toLowerCase() === destination.bytes32.toLowerCase()))
      throw new AppError('DESTINATION_DENIED', 'The cross-chain destination is outside the vault policy allowlist.', 409);
  } else {
    if (recipient === vaultId)
      throw new AppError('RECIPIENT_DENIED', 'Choose a merchant address other than this vault.', 409);
    if (!policy.recipients.includes(recipient))
      throw new AppError('RECIPIENT_DENIED', 'The recipient is outside the mandate allowlist.', 409);
  }
  if (value > BigInt(policy.perPaymentUnits))
    throw new AppError('PAYMENT_LIMIT', 'The amount exceeds the per-payment limit.', 409);
  if (policy.dailyUnits && (snapshot.dailySpent === undefined || snapshot.day === undefined))
    throw new AppError('INVALID_VAULT_SNAPSHOT', 'The vault did not report its daily spending state.', 503);
  if (policy.dailyUnits && value + reserved + BigInt(snapshot.dailySpent!) > BigInt(policy.dailyUnits))
    throw new AppError('DAILY_BUDGET', 'The available daily budget is too low.', 409);
  if (value + reserved + spent > BigInt(policy.weeklyUnits))
    throw new AppError('WEEKLY_BUDGET', 'The available weekly budget is too low.', 409);
  if (value + reserved + BigInt(snapshot.totalSpent) > BigInt(policy.lifetimeUnits))
    throw new AppError('LIFETIME_BUDGET', 'The available lifetime budget is too low.', 409);
  if (value + reserved > BigInt(snapshot.balance))
    throw new AppError('INSUFFICIENT_FUNDS', 'The available vault USDC balance is too low.', 409);
}

function mayHaveSettled(payment: Payment) {
  return payment.status === 'settled' || payment.status === 'verification_failed';
}

function displayChainLabel(domain: number) {
  const route = CCTP_TESTNET_ROUTES.find(item => item.domain === domain);
  return route ? `${route.label} (domain ${domain})` : `CCTP domain ${domain}`;
}

function signKey(secretValue: string, payloadB64: string) {
  return createHmac('sha256', secretValue).update('spp-api-key-v1:' + payloadB64).digest('base64url');
}

function encodeSignedKey(secretValue: string, payload: SignedPayload) {
  const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  return `spp_${encoded}.${signKey(secretValue, encoded)}`;
}

function decodeSignedKey(apiKey: string, secretValue: string): SignedPayload | undefined {
  if (!apiKey.startsWith('spp_') || !apiKey.includes('.')) return undefined;
  const [prefix, signature] = apiKey.slice(4).split('.');
  if (!prefix || !signature || signature.includes('.')) throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  const expected = signKey(secretValue, prefix);
  const supplied = Buffer.from(signature);
  const wanted = Buffer.from(expected);
  if (supplied.length !== wanted.length || !timingSafeEqual(supplied, wanted))
    throw new AppError('INVALID_API_KEY', 'The API key signature is invalid.', 401);
  let parsed: unknown;
  try { parsed = JSON.parse(Buffer.from(prefix, 'base64url').toString('utf8')); }
  catch { throw new AppError('INVALID_API_KEY', 'The API key payload is malformed.', 401); }
  const schema = z.object({
    v: z.literal(1), agentId: z.string(), treasuryId: z.string(), settlementChain: z.string(), token: z.string(),
    policyVersion: z.number().int().positive(), issuedAt: z.number().int().positive(), expiresAt: z.number().int().positive(),
    jti: z.string().optional(),
  });
  const result = schema.safeParse(parsed);
  if (!result.success) throw new AppError('INVALID_API_KEY', 'The API key payload is malformed.', 401);
  return result.data;
}

function quoteMaxFee(quote: CctpQuote, amount6: bigint) {
  const fee = BigInt(quote.maxFeeUnits);
  if (fee < 0n || fee >= amount6) throw new AppError('CCTP_INVALID_FEE', 'The CCTP maximum fee must be smaller than the transfer amount.', 400);
  return fee;
}

function normalizeContext(raw: unknown) {
  const fields = parse(paymentRequestSchema, raw);
  const recipient = fields.recipient ?? fields.destination_address ?? fields.destinationAddress;
  if (!recipient) throw new AppError('INVALID_INPUT', 'recipient: A recipient or destination address is required.');
  const service = fields.service ?? fields.category;
  const purpose = fields.purpose ?? fields.justification;
  if (!service) throw new AppError('INVALID_INPUT', 'service: A category or service name is required.');
  if (!purpose) throw new AppError('INVALID_INPUT', 'purpose: A justification or purpose is required.');
  const idempotencyKey = fields.idempotencyKey ?? fields.idempotency_key;
  if (!idempotencyKey) throw new AppError('INVALID_INPUT', 'idempotencyKey: An idempotency key is required.');
  const units = BigInt(amountUnits(fields.amount));
  const chain = fields.destination_chain ?? fields.destination_chain_id ?? fields.destinationChainId;
  let destination: CrossChainDestination | undefined;
  let normalizedRecipient: string;
  if (chain === undefined || chain === null || (typeof chain === 'string' && chain.trim().toLowerCase() === 'stellar')) {
    const parsed = recipientAddress.safeParse(recipient);
    if (!parsed.success) throw new AppError('INVALID_INPUT', 'recipient: Enter a Stellar G or C address when paying on Stellar.');
    normalizedRecipient = parsed.data;
  } else {
    const route = resolveCctpRoute(chain);
    if (!route) throw new AppError('CCTP_UNSUPPORTED_DOMAIN', `Unknown CCTP testnet chain "${String(chain)}". Use a supported chain slug or CCTP domain.`, 400);
    if (route.domain === STELLAR_CCTP_DOMAIN) {
      const parsed = recipientAddress.safeParse(recipient);
      if (!parsed.success) throw new AppError('INVALID_INPUT', 'recipient: Enter a Stellar G or C address when paying on Stellar.');
      normalizedRecipient = parsed.data;
    } else {
      let normalized;
      try { normalized = normalizeDestinationRecipient(route.domain, recipient); }
      catch (error) {
        if (error instanceof AppError) throw error;
        throw new AppError('INVALID_DESTINATION', `Enter a valid ${route.label} address for the ${route.slug} destination.`, 400);
      }
      if (units % 10n !== 0n)
        throw new AppError('CCTP_PRECISION', 'CCTP amounts support at most six decimal places. Round the USDC amount to six decimals.', 400);
      normalizedRecipient = normalized.address;
      destination = { domain: route.domain, chain: route.slug, label: route.label, family: route.family,
        address: normalized.address, bytes32: normalized.bytes32 };
    }
  }
  return { recipient: normalizedRecipient, amount: fields.amount, units: units.toString(), service, purpose,
    evidence: fields.evidence ?? '', idempotencyKey, destination } satisfies NormalizedRequest;
}

function destinationAllowed(vault: Vault, snapshot: VaultSnapshot, destination?: CrossChainDestination) {
  if (!destination) return;
  if (snapshot.bridgeDestinations === undefined)
    throw new AppError('CCTP_VAULT_UPGRADE_REQUIRED', 'This vault was created before cross-chain destinations were enabled. Create a new vault on the current contract version.', 409);
  const onChain = snapshot.bridgeDestinations?.some(entry => entry.domain === destination.domain &&
    entry.recipient.toLowerCase() === destination.bytes32.toLowerCase()) ?? false;
  const local = vault.policy.destinations?.some(entry => entry.domain === destination.domain &&
    entry.bytes32.toLowerCase() === destination.bytes32.toLowerCase()) ?? false;
  if (!onChain || !local)
    throw new AppError('DESTINATION_DENIED', 'This cross-chain destination is not in the vault policy allowlist.', 409);
}

function bindRequest(vault: Vault, input: {
  id: string; request: NormalizedRequest; idempotencyDigest: string; inputDigest: string; now: number;
  checkout?: X402Checkout; maxFeeUnits?: string;
}): Payment {
  const { id, request, idempotencyDigest, inputDigest, now, checkout, maxFeeUnits } = input;
  const expires = Math.min(vault.policy.validUntil, Math.floor((now + REQUEST_AGE) / 1000));
  const routeText = request.destination
    ? `Cross-chain CCTP destination: ${request.destination.chain} (domain ${request.destination.domain})`
    : undefined;
  const evidence = [request.evidence, routeText].filter(Boolean).join('\n');
  const exactRequest = JSON.stringify({
    network: NETWORK, treasury_id: vault.id, agent_id: vault.id, policy_version: vault.policyVersion,
    mandate_hash: vault.policy.mandateHash, asset: USDC_CONTRACT, amount_units: request.units,
    recipient: request.recipient, expires_at: expires, service: request.service, purpose: request.purpose,
    evidence: checkout ? `${evidence}\nMerchant checkout ${JSON.stringify(checkout)}`.trim() : evidence,
  });
  if (Buffer.byteLength(exactRequest, 'utf8') > 12_000)
    throw new AppError('REQUEST_TOO_LARGE', 'The payment context exceeds 12,000 UTF-8 bytes. Shorten the service, purpose, or evidence.');
  return {
    id, vaultId: vault.id, recipient: request.recipient, amountUnits: request.units, service: request.service,
    purpose: request.purpose, policyVersion: vault.policyVersion,
    mandateHash: vault.policy.mandateHash, requestHash: hashText(exactRequest), exactRequest,
    idempotencyKey: idempotencyDigest, inputHash: inputDigest, createdAt: now, expiresAt: expires * 1000, status: 'queued',
    ...(request.destination ? {
      destinationChain: request.destination.chain, destinationLabel: request.destination.label,
      destinationFamily: request.destination.family, destinationDomain: request.destination.domain,
      mintRecipient: request.destination.bytes32,
      ...(maxFeeUnits ? { maxFeeUnits } : {}),
    } : {}),
    ...(checkout ? { checkout } : {}),
  };
}

function policyView(policy: Policy, version: number) {
  return {
    version,
    mandate: policy.mandate,
    mandateHash: policy.mandateHash,
    perPayment: displayAmount(policy.perPaymentUnits),
    ...(policy.dailyUnits ? { daily: displayAmount(policy.dailyUnits) } : {}),
    weekly: displayAmount(policy.weeklyUnits),
    lifetime: displayAmount(policy.lifetimeUnits),
    validUntil: new Date(policy.validUntil * 1000).toISOString(),
    recipients: policy.recipients,
    destinations: policy.destinations?.map(item => ({ domain: item.domain, chain: item.chain, label: item.label,
      family: item.family, address: item.address })) ?? [],
  };
}

function blockedIssues(vault: Vault, snapshot: VaultSnapshot, executor: string, now: number) {
  const blockers: Array<{ code: string; message: string }> = [];
  if (!snapshot.active || snapshot.paused || vault.status === 'paused' || vault.status === 'revoked')
    blockers.push({ code: 'VAULT_INACTIVE', message: 'The Stellar vault is paused or revoked.' });
  if (snapshot.executor !== executor)
    blockers.push({ code: 'EXECUTOR_CHANGED', message: 'The configured executor no longer controls this vault.' });
  if (snapshot.policyVersion !== vault.policyVersion || !samePolicy(snapshot.policy, vault.policy) ||
      !sameDestinations(vault.policy.destinations, snapshot.bridgeDestinations))
    blockers.push({ code: 'POLICY_CHANGED', message: 'The on-chain mandate no longer matches the recorded policy.' });
  if (vault.policy.validUntil * 1000 <= now)
    blockers.push({ code: 'POLICY_EXPIRED', message: 'The spending mandate has expired.' });
  if (BigInt(snapshot.balance) <= 0n)
    blockers.push({ code: 'INSUFFICIENT_FUNDS', message: 'The vault has no USDC balance.' });
  return blockers;
}

export class Payments {
  private readonly keySecret: string;

  constructor(private readonly store: AtomicStore, private readonly stellar: Settlement, private readonly now = Date.now,
    private readonly options: PaymentsOptions = {}) {
    this.keySecret = options.keySecret ?? ('spp-dev-key-v1:' + stellar.executor);
  }

  private resolveKey(state: State, apiKey: string): { vault: Vault; digest: string; binding: KeyBinding } {
    const digest = hashText(apiKey);
    const vault = state.vaults.find(entry => entry.keyDigest === digest);
    if (vault) {
      const signed = decodeSignedKey(apiKey, this.keySecret);
      if (signed) {
        if (signed.expiresAt <= this.now())
          throw new AppError('API_KEY_EXPIRED', 'This agent API key has expired. Ask the owner to issue a new key.', 401);
        if (signed.agentId !== vault.id || signed.treasuryId !== vault.id || signed.settlementChain !== NETWORK || signed.token !== USDC_CONTRACT)
          throw new AppError('API_KEY_BINDING_MISMATCH', 'This API key is bound to another agent, treasury, chain, or token.', 401);
        if (signed.policyVersion !== vault.policyVersion)
          throw new AppError('API_KEY_POLICY_STALE', 'The vault policy changed after this key was issued. Ask the owner to rotate the key for the current policy version.', 409);
        return { vault, digest, binding: { type: 'signed', issuedAt: signed.issuedAt, expiresAt: signed.expiresAt, policyVersion: signed.policyVersion } };
      }
      if (!/^spp_[A-Za-z0-9_-]{43}$/.test(apiKey))
        throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
      return { vault, digest, binding: { type: 'legacy', policyVersion: vault.policyVersion } };
    }
    throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  }

  private async quoteFor(destination: CrossChainDestination, units: string): Promise<string> {
    const bridge = this.options.bridge;
    if (!bridge || !bridge.spendReady(destination.domain))
      throw new AppError('CCTP_ROUTE_UNAVAILABLE', `Cross-chain payments to ${destination.label} are not currently enabled. Supported destinations: ${this.supportedChains().filter(item => item.spendEnabled).map(item => item.chain).join(', ') || 'none'}.`, 409);
    const amount6 = BigInt(units) / 10n;
    const quote = await bridge.quoteSpend(destination.domain, amount6.toString());
    const fee = quoteMaxFee(quote, amount6);
    return (fee * 10n).toString();
  }

  supportedChains() {
    return CCTP_TESTNET_ROUTES.map(route => ({ domain: route.domain, chain: route.slug, label: route.label,
      family: route.family, spendEnabled: route.domain !== STELLAR_CCTP_DOMAIN && !!this.options.bridge?.spendReady(route.domain) }));
  }

  async agentScope(apiKey: string) {
    return this.resolveKey(await this.store.read(), apiKey).vault.id;
  }

  async keyScope(apiKey: string) {
    return this.resolveKey(await this.store.read(), apiKey).digest;
  }

  async issueKey(owner: string, vaultId: string): Promise<string> {
    const now = this.now();
    const state = await this.store.read();
    const vault = ownedVault(state, owner, vaultId);
    const payload: SignedPayload = { v: 1, agentId: vault.id, treasuryId: vault.id, settlementChain: NETWORK,
      token: USDC_CONTRACT, policyVersion: vault.policyVersion, issuedAt: now, expiresAt: now + KEY_LIFETIME_MS, jti: secret() };
    const apiKey = encodeSignedKey(this.keySecret, payload);
    const digest = hashText(apiKey);
    await this.store.update(current => {
      const owned = ownedVault(current, owner, vaultId);
      return { ...current, vaults: current.vaults.map(entry => entry.id === owned.id ? { ...entry, keyDigest: digest,
        keyBinding: { type: 'signed', issuedAt: payload.issuedAt, expiresAt: payload.expiresAt,
          policyVersion: payload.policyVersion, settlementChain: payload.settlementChain, token: payload.token } } : entry) };
    });
    return apiKey;
  }

  async list(apiKey: string, limit = 25) {
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const bound = Math.min(Math.max(Number.isInteger(limit) ? limit : 25, 1), 100);
    return state.payments.filter(payment => payment.vaultId === vault.id).toReversed().slice(0, bound).map(payment => paymentView(payment));
  }

  async get(apiKey: string, rawId: string) {
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const id = parse(hash32, rawId);
    const payment = state.payments.find(entry => entry.id === id && entry.vaultId === vault.id);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This payment request was not found.', 404);
    return paymentView(payment);
  }

  async recover(apiKey: string, idempotencyKey: string) {
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const digest = hashText(parse(idempotencyKeySchema, idempotencyKey));
    const payment = state.payments.find(entry => entry.vaultId === vault.id && entry.idempotencyKey === digest);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'No request exists for this idempotency key.', 404);
    return paymentView(payment);
  }

  async listForOwner(owner: string, limit = 10): Promise<Payment[]> {
    const state = await this.store.read();
    const vaultIds = new Set(state.vaults.filter(vault => vault.owner === owner).map(vault => vault.id));
    return state.payments.filter(payment => vaultIds.has(payment.vaultId)).toReversed()
      .slice(0, Math.min(Math.max(limit, 1), 100));
  }

  async getForOwner(owner: string, rawId: string) {
    const state = await this.store.read();
    const id = parse(hash32, rawId);
    const vaultIds = new Set(state.vaults.filter(vault => vault.owner === owner).map(vault => vault.id));
    const payment = state.payments.find(entry => entry.id === id && vaultIds.has(entry.vaultId));
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This payment request was not found.', 404);
    return paymentView(payment);
  }

  async explorerList(limit = 50, query?: string) {
    const state = await this.store.read();
    const bound = Math.min(Math.max(Number.isInteger(limit) ? limit : 50, 1), 100);
    const needle = query?.trim().toLowerCase();
    const rows = state.payments.toReversed().filter(payment => !needle ||
      payment.id.toLowerCase().includes(needle) || payment.service.toLowerCase().includes(needle) ||
      payment.purpose.toLowerCase().includes(needle));
    return rows.slice(0, bound).map(explorerPaymentView);
  }

  async explorerGet(rawId: string) {
    const state = await this.store.read();
    const id = parse(hash32, rawId);
    const payment = state.payments.find(entry => entry.id === id);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This payment request was not found.', 404);
    return explorerPaymentView(payment);
  }

  async profile(apiKey: string) {
    const state = await this.store.read();
    const { vault, binding } = this.resolveKey(state, apiKey);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertVaultIdentity(vault, snapshot);
    return {
      vaultId: vault.id,
      treasuryId: vault.id,
      agentId: vault.id,
      name: vault.name,
      status: vault.status ?? (snapshot.paused ? 'paused' : snapshot.active ? 'active' : 'revoked'),
      executor: snapshot.executor,
      token: snapshot.token,
      balance: displayAmount(snapshot.balance),
      ...(snapshot.dailySpent === undefined ? {} : { dailySpent: displayAmount(snapshot.dailySpent) }),
      weeklySpent: displayAmount(snapshot.weeklySpent),
      totalSpent: displayAmount(snapshot.totalSpent),
      policy: policyView(vault.policy, snapshot.policyVersion),
      keyBinding: binding,
      synchronized: snapshot.policyVersion === vault.policyVersion && samePolicy(vault.policy, snapshot.policy) &&
        sameDestinations(vault.policy.destinations, snapshot.bridgeDestinations),
    };
  }

  async safePolicy(apiKey: string) {
    const state = await this.store.read();
    const { vault, binding } = this.resolveKey(state, apiKey);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertVaultIdentity(vault, snapshot);
    const warnings: string[] = [];
    if (binding.type === 'legacy') warnings.push('This legacy API key is not signed or expiring. Rotate it from the workspace.');
    if (binding.expiresAt && binding.expiresAt - this.now() < 7 * 24 * 60 * 60 * 1000)
      warnings.push('This API key expires within 7 days.');
    for (const blocker of blockedIssues(vault, snapshot, this.stellar.executor, this.now())) warnings.push(blocker.message);
    return {
      vaultId: vault.id, agentId: vault.id, name: vault.name,
      settlementChain: NETWORK, token: USDC_CONTRACT, backend: 'stellar-vault',
      policyVersion: vault.policyVersion,
      binding: { type: binding.type, policyVersion: binding.policyVersion,
        ...(binding.issuedAt ? { issuedAt: new Date(binding.issuedAt).toISOString() } : {}),
        ...(binding.expiresAt ? { expiresAt: new Date(binding.expiresAt).toISOString() } : {}),
        boundToAgent: true, boundToTreasury: true, boundToSettlementChain: true, boundToToken: true },
      supportedChains: this.supportedChains(),
      warnings,
    };
  }

  async balance(apiKey: string) {
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertVaultIdentity(vault, snapshot);
    const blockers = blockedIssues(vault, snapshot, this.stellar.executor, this.now());
    const weeklyCap = BigInt(snapshot.policy.weeklyUnits);
    const weeklySpent = BigInt(snapshot.weeklySpent);
    const weeklyRemaining = weeklyCap > weeklySpent ? weeklyCap - weeklySpent : 0n;
    return {
      vaultId: vault.id, settlementChain: NETWORK, token: USDC_CONTRACT, tokenSymbol: 'USDC',
      balance: displayAmount(snapshot.balance), balanceUnits: snapshot.balance,
      weeklySpent: displayAmount(snapshot.weeklySpent), weeklyCap: displayAmount(snapshot.policy.weeklyUnits),
      weeklyRemaining: displayAmount(weeklyRemaining.toString()),
      perTransactionCap: displayAmount(snapshot.policy.perPaymentUnits),
      ...(snapshot.dailySpent === undefined ? {} : { dailySpent: displayAmount(snapshot.dailySpent) }),
      policyVersion: snapshot.policyVersion,
      readyToSpend: blockers.length === 0,
      blockers,
    };
  }

  async ownerBalance(owner: string) {
    const state = await this.store.read();
    const vaults = state.vaults.filter(vault => vault.owner === owner);
    const rows = await Promise.allSettled(vaults.map(async vault => {
      const snapshot = await this.stellar.snapshot(vault.id);
      const blockers = blockedIssues(vault, snapshot, this.stellar.executor, this.now());
      return { vaultId: vault.id, name: vault.name, balance: displayAmount(snapshot.balance),
        readyToSpend: blockers.length === 0, blockers };
    }));
    return rows.flatMap((result, index) => result.status === 'fulfilled'
      ? [{ ...result.value, name: vaults[index]!.name }]
      : [{ vaultId: vaults[index]!.id, name: vaults[index]!.name, balance: 'unavailable', readyToSpend: false, blockers: [{ code: 'STELLAR_READ_UNAVAILABLE', message: 'Balance could not be read.' }] }]);
  }

  async stats(apiKey: string) {
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const payments = state.payments.filter(payment => payment.vaultId === vault.id);
    const byStatus: Record<string, number> = {};
    let settledUnits = 0n;
    let settled = 0;
    let last30Requests = 0;
    let last30Units = 0n;
    const cutoff = this.now() - 30 * 24 * 60 * 60 * 1000;
    for (const payment of payments) {
      byStatus[payment.status] = (byStatus[payment.status] ?? 0) + 1;
      if (payment.status === 'settled') {
        settled++;
        settledUnits += BigInt(payment.amountUnits);
        if (payment.createdAt >= cutoff) last30Units += BigInt(payment.amountUnits);
      }
      if (payment.createdAt >= cutoff) last30Requests++;
    }
    const terminal = payments.filter(payment => ['settled', 'rejected', 'failed', 'verification_failed', 'expired'].includes(payment.status)).length;
    return {
      vaultId: vault.id,
      totalRequests: payments.length,
      byStatus,
      settledCount: settled,
      settledVolume: displayAmount(String(settledUnits)),
      averageSettled: settled ? displayAmount(String(settledUnits / BigInt(settled))) : '0',
      successRate: terminal ? Math.round((settled / terminal) * 1000) / 10 : 0,
      last30Days: { requests: last30Requests, settledVolume: displayAmount(String(last30Units)) },
      latestRequestAt: payments.length ? new Date(Math.max(...payments.map(payment => payment.createdAt))).toISOString() : undefined,
    };
  }

  async preflight(apiKey: string, input: unknown) {
    const fields = parse(preflightSchema, input);
    const address = fields.recipient ?? fields.destination_address ?? fields.destinationAddress;
    if (!address) throw new AppError('INVALID_INPUT', 'recipient: A recipient or destination address is required.');
    const state = await this.store.read();
    const { vault } = this.resolveKey(state, apiKey);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertPaymentAuthority(vault, snapshot, this.stellar.executor, this.now());
    const units = BigInt(amountUnits(fields.amount));
    const chain = fields.destination_chain ?? fields.destination_chain_id ?? fields.destinationChainId;
    const route = chain === undefined || (typeof chain === 'string' && chain.trim().toLowerCase() === 'stellar')
      ? undefined : resolveCctpRoute(chain);
    if (chain !== undefined && !route)
      throw new AppError('CCTP_UNSUPPORTED_DOMAIN', `Unknown CCTP testnet chain "${String(chain)}".`, 400);
    const crossChain = !!route && route.domain !== STELLAR_CCTP_DOMAIN;
    let recipient = address;
    let destination: CrossChainDestination | undefined;
    const issues: Array<{ code: string; message: string }> = [];
    if (crossChain && route) {
      let normalized;
      try { normalized = normalizeDestinationRecipient(route.domain, address); }
      catch { throw new AppError('INVALID_DESTINATION', `Enter a valid ${route.label} address for ${route.slug}.`, 400); }
      recipient = normalized.address;
      destination = { domain: route.domain, chain: route.slug, label: route.label, family: route.family,
        address: normalized.address, bytes32: normalized.bytes32 };
      if (units % 10n !== 0n) issues.push({ code: 'CCTP_PRECISION', message: 'CCTP amounts support at most six decimal places.' });
      if (snapshot.bridgeDestinations === undefined)
        issues.push({ code: 'CCTP_VAULT_UPGRADE_REQUIRED', message: 'This vault does not support cross-chain destinations.' });
      else if (!snapshot.bridgeDestinations.some(entry => entry.domain === destination!.domain &&
          entry.recipient.toLowerCase() === destination!.bytes32.toLowerCase()))
        issues.push({ code: 'DESTINATION_DENIED', message: 'The cross-chain destination is outside the vault policy allowlist.' });
      if (!this.options.bridge?.spendReady(route.domain))
        issues.push({ code: 'CCTP_ROUTE_UNAVAILABLE', message: `Cross-chain payments to ${route.label} are not enabled.` });
      else {
        try {
          const amount6 = units / 10n;
          const quote = await this.options.bridge.quoteSpend(route.domain, amount6.toString());
          quoteMaxFee(quote, amount6);
        } catch (error) {
          if (error instanceof AppError) issues.push({ code: error.code, message: error.message });
          else issues.push({ code: 'CCTP_QUOTE_UNAVAILABLE', message: 'Circle could not quote this route.' });
        }
      }
    } else {
      const parsed = recipientAddress.safeParse(address);
      if (!parsed.success) throw new AppError('INVALID_INPUT', 'recipient: Enter a Stellar G or C address.');
      const allowlisted = snapshot.policy.recipients.includes(parsed.data);
      if (!allowlisted) issues.push({ code: 'RECIPIENT_DENIED', message: 'The recipient is outside the mandate allowlist.' });
      try { await this.stellar.assertRecipientReady?.(parsed.data); }
      catch (error) {
        if (error instanceof AppError) issues.push({ code: error.code, message: error.message });
        else throw error;
      }
    }
    if (units > BigInt(snapshot.policy.perPaymentUnits))
      issues.push({ code: 'PAYMENT_LIMIT', message: 'The amount exceeds the per-payment limit.' });
    if (snapshot.policy.dailyUnits && snapshot.dailySpent !== undefined && units + BigInt(snapshot.dailySpent) > BigInt(snapshot.policy.dailyUnits))
      issues.push({ code: 'DAILY_BUDGET', message: 'The available daily budget is too low.' });
    if (units + BigInt(snapshot.weeklySpent) > BigInt(snapshot.policy.weeklyUnits))
      issues.push({ code: 'WEEKLY_BUDGET', message: 'The available weekly budget is too low.' });
    if (units + BigInt(snapshot.totalSpent) > BigInt(snapshot.policy.lifetimeUnits))
      issues.push({ code: 'LIFETIME_BUDGET', message: 'The available lifetime budget is too low.' });
    if (units > BigInt(snapshot.balance))
      issues.push({ code: 'INSUFFICIENT_FUNDS', message: 'The available vault USDC balance is too low.' });
    const perPaymentRemaining = BigInt(snapshot.policy.perPaymentUnits) > units ? BigInt(snapshot.policy.perPaymentUnits) - units : 0n;
    return {
      ready: issues.length === 0,
      recipient,
      amount: fields.amount,
      amountUnits: units.toString(),
      allowlisted: crossChain ? !issues.some(issue => issue.code === 'DESTINATION_DENIED') : snapshot.policy.recipients.includes(recipient),
      recipientReady: !issues.some(issue => issue.code.startsWith('RECIPIENT_')),
      balance: displayAmount(snapshot.balance),
      perPaymentRemaining: displayAmount(perPaymentRemaining.toString()),
      policyVersion: snapshot.policyVersion,
      ...(destination ? { destination: { domain: destination.domain, chain: destination.chain, label: destination.label,
        family: destination.family, address: destination.address } } : { destinationChain: 'stellar-testnet', destinationLabel: 'Stellar Testnet' }),
      issues,
    };
  }

  private async allocate(vault: Vault, request: NormalizedRequest, keyDigest: string, checkout?: X402Checkout,
    owner?: string) {
    const state = await this.store.read();
    const idempotencyDigest = hashText(request.idempotencyKey);
    const id = hashText(JSON.stringify([NETWORK, vault.id, vault.policyVersion, keyDigest, idempotencyDigest]));
    const inputDigest = hashText(JSON.stringify({ recipient: request.recipient, units: request.units, service: request.service,
      purpose: request.purpose, evidence: request.evidence,
      destination: request.destination ? { domain: request.destination.domain, bytes32: request.destination.bytes32 } : undefined,
      ...(checkout ? { checkout } : {}) }));
    const findDuplicate = (current: State) => current.payments.find(entry => entry.vaultId === vault.id && entry.idempotencyKey === idempotencyDigest);
    const prior = findDuplicate(state);
    if (prior) return duplicate(prior, inputDigest);
    if (checkout && (!vault.policy.dailyUnits || !this.stellar.prepareX402))
      throw new AppError('X402_REQUIRES_PASSKEY', 'Create a passkey vault before authorizing an x402 checkout.', 409);
    if (checkout && request.destination)
      throw new AppError('INVALID_DESTINATION', 'x402 merchant checkout settles on Stellar only.', 409);
    const seenSettlements = new Set(state.payments.filter(entry => entry.vaultId === vault.id && mayHaveSettled(entry)).map(entry => entry.id));
    const snapshot = await this.stellar.snapshot(vault.id);
    assertPaymentAuthority(vault, snapshot, this.stellar.executor, this.now());
    destinationAllowed(vault, snapshot, request.destination);
    if (!request.destination) await this.stellar.assertRecipientReady?.(request.recipient);
    const maxFeeUnits = request.destination ? await this.quoteFor(request.destination, request.units) : undefined;
    const saved = await this.store.update(current => {
      const active = owner
        ? current.vaults.find(entry => entry.id === vault.id && entry.owner === owner)
        : current.vaults.find(entry => entry.id === vault.id && entry.keyDigest === keyDigest);
      if (!active) throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
      const replay = findDuplicate(current);
      if (replay) return current;
      const now = this.now();
      assertPaymentAuthority(active, snapshot, this.stellar.executor, now);
      destinationAllowed(active, snapshot, request.destination);
      const fresh = prune(current, now);
      const reserved = fresh.payments.filter(entry => entry.vaultId === active.id &&
        (entry.status === 'executing' || entry.status === 'bridging' || (pending(entry.status) && entry.policyVersion === snapshot.policyVersion && entry.expiresAt > now) ||
          (mayHaveSettled(entry) && !seenSettlements.has(entry.id))));
      assertLimits(active.id, snapshot, request.recipient, request.units, reserved, request.destination);
      const payment = bindRequest(active, { id, request, idempotencyDigest, inputDigest, now, checkout, maxFeeUnits });
      const next = { ...fresh, payments: [...fresh.payments, payment] };
      assertStorageCapacity(next);
      return next;
    });
    return duplicate(findDuplicate(saved)!, inputDigest);
  }

  async create(apiKey: string, input: unknown, checkout?: X402Checkout) {
    const state = await this.store.read();
    const { vault, digest } = this.resolveKey(state, apiKey);
    const request = normalizeContext(input);
    return this.allocate(vault, request, digest, checkout);
  }

  async createForOwner(owner: string, vaultId: string, input: unknown, keyLabel: string) {
    const state = await this.store.read();
    const vault = ownedVault(state, owner, vaultId);
    const request = normalizeContext(input);
    return this.allocate(vault, request, hashText('owner-key:' + owner + ':' + keyLabel), undefined, owner);
  }

  async createX402(apiKey: string, input: unknown) {
    const { checkout, ...fields } = parse(x402RequestSchema, input);
    return this.create(apiKey, { ...fields, amount: displayAmount(checkout.requirements.amount), recipient: checkout.requirements.payTo }, checkout);
  }

  private checkoutPayment(state: State, apiKey: string, rawId: string) {
    const id = parse(hash32, rawId);
    const { vault } = this.resolveKey(state, apiKey);
    const payment = state.payments.find(entry => entry.id === id && entry.vaultId === vault.id && entry.checkout);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This merchant payment was not found.', 404);
    return payment;
  }

  async getX402(apiKey: string, rawId: string) {
    const state = await this.store.read();
    const payment = this.checkoutPayment(state, apiKey, rawId);
    const auth = payment.x402Authorization;
    const expired = !!auth && auth.validUntil * 1000 <= this.now();
    const response = paymentView(payment);
    const payload = !expired && payment.status === 'awaiting_settlement' && auth ? {
      x402Version: 2, accepted: payment.checkout!.requirements, resource: payment.checkout!.resource,
      payload: { transaction: auth.transaction },
    } : undefined;
    return { ...response, ...(payload ? { payload, authorizationExpiresAt: new Date(auth!.validUntil * 1000).toISOString() } : {}) };
  }

  async confirmX402(apiKey: string, rawId: string, input: unknown) {
    const { transactionHash } = parse(receiptSchema, input);
    const payment = this.checkoutPayment(await this.store.read(), apiKey, rawId);
    if (payment.status === 'settled' && payment.transactionHash === transactionHash) return paymentView(payment);
    if (!payment.x402Authorization || !this.stellar.inspectX402)
      throw new AppError('APPROVAL_MISSING', 'Wait for an approved merchant payment authorization.', 409);
    const outcome = await this.stellar.inspectX402(payment, transactionHash);
    if (outcome === 'missing') throw new AppError('PAYMENT_RECEIPT_PENDING', 'Wait for the completed Stellar transaction and retry.', 409);
    if (outcome !== 'settled') throw new AppError('PAYMENT_RECEIPT_MISMATCH', 'The Stellar receipt does not match this merchant authorization.', 409);
    const saved = await this.store.update(current => {
      const record = this.checkoutPayment(current, apiKey, rawId);
      if (record.status === 'settled') {
        if (record.transactionHash === transactionHash) return current;
        throw new AppError('PAYMENT_RECEIPT_MISMATCH', 'This payment already has a different receipt.', 409);
      }
      return { ...current, payments: current.payments.map(item => item.id === record.id
        ? { ...item, status: 'settled', transactionHash, retryAt: undefined } : item) };
    });
    return paymentView(this.checkoutPayment(saved, apiKey, rawId));
  }
}

function duplicate(payment: Payment, digest: string) {
  if (payment.inputHash !== digest)
    throw new AppError('IDEMPOTENCY_CONFLICT', 'This idempotency key already identifies a different payment request.', 409);
  return paymentView(payment);
}

export function explorerPaymentView(payment: Payment) {
  const view = paymentView(payment);
  return {
    id: view.id,
    service: view.service,
    purpose: view.purpose,
    amount: view.amount,
    amountUnits: view.amountUnits,
    status: view.status,
    decision: view.decision,
    reason: view.reason,
    denialCode: view.denialCode,
    paid: view.paid,
    policyVersion: view.policyVersion,
    recipient: view.recipient,
    destinationAddress: view.destinationAddress,
    destinationChain: view.destinationChain,
    destinationLabel: view.destinationLabel,
    destinationFamily: view.destinationFamily,
    destinationDomain: view.destinationDomain,
    route: view.route,
    genlayerHash: view.genlayerHash,
    transactionHash: view.transactionHash,
    sourceExplorerUrl: view.sourceExplorerUrl,
    destinationExplorerUrl: view.destinationExplorerUrl,
    explorerUrl: view.explorerUrl,
    bridge: view.bridge,
    createdAt: view.createdAt,
    expiresAt: view.expiresAt,
  };
}
