import { z } from 'zod';
import {
  AppError, NETWORK, USDC_CONTRACT, amountSchema, amountUnits, hash32, hashText, parse, paymentView, pending,
  recipientAddress, samePolicy, secret, wellFormedText, type Payment, type Vault, type VaultSnapshot,
} from './domain.js';
import type { Settlement } from './stellar-port.js';
import { assertStorageCapacity, prune, type AtomicStore, type State } from './store.js';

// Admission reservations and canonical bindings adapted from AgentPay, MIT, Copyright 2026 AgentPay contributors.
const REQUEST_AGE = 60 * 60 * 1000;
export const paymentRequestSchema = z.strictObject({
  recipient: recipientAddress,
  amount: amountSchema,
  service: z.string().trim().min(1).max(2000).refine(wellFormedText, 'Use valid Unicode text.'),
  purpose: z.string().trim().min(1).max(2000).refine(wellFormedText, 'Use valid Unicode text.'),
  evidence: z.string().max(10_000).refine(wellFormedText, 'Use valid Unicode text.').optional(),
  idempotencyKey: z.string().trim().min(1).max(128),
});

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
  if (snapshot.policyVersion !== vault.policyVersion || !samePolicy(snapshot.policy, vault.policy))
    throw new AppError('POLICY_CHANGED', 'The on-chain mandate no longer matches this policy.', 409);
  if (vault.policy.validUntil * 1000 <= now)
    throw new AppError('POLICY_EXPIRED', 'The mandate has expired.', 409);
}

export function assertLimits(snapshot: VaultSnapshot, recipient: string, units: string, payments: Payment[]) {
  const value = BigInt(units);
  const { policy } = snapshot;
  const reserved = payments.reduce((total, payment) => total + BigInt(payment.amountUnits), 0n);
  const spent = BigInt(snapshot.weeklySpent);
  if (!policy.recipients.includes(recipient))
    throw new AppError('RECIPIENT_DENIED', 'The recipient is outside the mandate allowlist.', 409);
  if (value > BigInt(policy.perPaymentUnits))
    throw new AppError('PAYMENT_LIMIT', 'The amount exceeds the per-payment limit.', 409);
  if (value + reserved + spent > BigInt(policy.weeklyUnits))
    throw new AppError('WEEKLY_BUDGET', 'The available weekly budget is too low.', 409);
  if (value + reserved + BigInt(snapshot.totalSpent) > BigInt(policy.lifetimeUnits))
    throw new AppError('LIFETIME_BUDGET', 'The available lifetime budget is too low.', 409);
  if (value + reserved > BigInt(snapshot.balance))
    throw new AppError('INSUFFICIENT_FUNDS', 'The available vault USDC balance is too low.', 409);
}

function agentVault(state: State, digest: string): Vault {
  const vault = state.vaults.find(entry => entry.keyDigest === digest);
  if (!vault) throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  return vault;
}

function apiKeyDigest(apiKey: string) {
  if (!/^spp_[A-Za-z0-9_-]{43}$/.test(apiKey))
    throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  return hashText(apiKey);
}

function duplicate(payment: Payment, digest: string) {
  if (payment.inputHash !== digest)
    throw new AppError('IDEMPOTENCY_CONFLICT', 'This idempotency key already identifies a different payment request.', 409);
  return paymentView(payment);
}

function mayHaveSettled(payment: Payment) {
  return payment.status === 'settled' || payment.status === 'verification_failed';
}

export class Payments {
  constructor(private readonly store: AtomicStore, private readonly stellar: Settlement, private readonly now = Date.now) {}

  async agentScope(apiKey: string) {
    return agentVault(await this.store.read(), apiKeyDigest(apiKey)).id;
  }

  async issueKey(owner: string, vaultId: string): Promise<string> {
    const apiKey = 'spp_' + secret();
    const digest = apiKeyDigest(apiKey);
    await this.store.update(state => {
      const vault = ownedVault(state, owner, vaultId);
      return { ...state, vaults: state.vaults.map(entry => entry.id === vault.id ? { ...entry, keyDigest: digest } : entry) };
    });
    return apiKey;
  }

  async list(apiKey: string) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
    return state.payments.filter(payment => payment.vaultId === vault.id).toReversed().map(payment => paymentView(payment));
  }

  async get(apiKey: string, rawId: string) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
    const id = parse(hash32, rawId);
    const payment = state.payments.find(entry => entry.id === id && entry.vaultId === vault.id);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This payment request was not found.', 404);
    return paymentView(payment);
  }

  async create(apiKey: string, input: unknown) {
    const keyDigest = apiKeyDigest(apiKey);
    const state = await this.store.read();
    const vault = agentVault(state, keyDigest);
    const { recipient, amount, service, purpose, evidence = '', idempotencyKey } = parse(paymentRequestSchema, input);
    const units = amountUnits(amount);
    const idempotencyDigest = hashText(idempotencyKey);
    const id = hashText(JSON.stringify([NETWORK, vault.id, idempotencyDigest]));
    const inputDigest = hashText(JSON.stringify({ recipient, units, service, purpose, evidence }));
    const findDuplicate = (s: State) => s.payments.find(p => p.vaultId === vault.id && p.idempotencyKey === idempotencyDigest);
    const prior = findDuplicate(state);
    if (prior) return duplicate(prior, inputDigest);

    const seenSettlements = new Set(state.payments.filter(p => p.vaultId === vault.id && mayHaveSettled(p)).map(p => p.id));
    const snapshot = await this.stellar.snapshot(vault.id);
    const saved = await this.store.update(current => {
      const active = agentVault(current, keyDigest);
      const replay = findDuplicate(current);
      if (replay) return current;
      const now = this.now();
      assertPaymentAuthority(active, snapshot, this.stellar.executor, now);
      const fresh = prune(current, now);
      const reserved = fresh.payments.filter(p => p.vaultId === active.id &&
        (p.status === 'executing' || (pending(p.status) && p.policyVersion === snapshot.policyVersion && p.expiresAt > now) ||
          (mayHaveSettled(p) && !seenSettlements.has(p.id))));
      assertLimits(snapshot, recipient, units, reserved);
      const payment = bindRequest(active, { id, recipient, units, service, purpose, evidence, idempotencyDigest, inputDigest, now });
      const next = { ...fresh, payments: [...fresh.payments, payment] };
      assertStorageCapacity(next);
      return next;
    });
    return duplicate(findDuplicate(saved)!, inputDigest);
  }
}

function bindRequest(vault: Vault, input: {
  id: string; recipient: string; units: string; service: string; purpose: string; evidence: string;
  idempotencyDigest: string; inputDigest: string; now: number;
}): Payment {
  const { id, recipient, units, service, purpose, evidence, idempotencyDigest, inputDigest, now } = input;
  const expires = Math.min(vault.policy.validUntil, Math.floor((now + REQUEST_AGE) / 1000));
  const exactRequest = JSON.stringify({
    network: NETWORK, treasury_id: vault.id, agent_id: vault.id, policy_version: vault.policyVersion,
    mandate_hash: vault.policy.mandateHash, asset: USDC_CONTRACT, amount_units: units,
    recipient, expires_at: expires, service, purpose, evidence,
  });
  if (Buffer.byteLength(exactRequest, 'utf8') > 12_000)
    throw new AppError('REQUEST_TOO_LARGE', 'The payment context exceeds 12,000 UTF-8 bytes. Shorten the service, purpose, or evidence.');
  return {
    id, vaultId: vault.id, recipient, amountUnits: units, service, purpose, policyVersion: vault.policyVersion,
    mandateHash: vault.policy.mandateHash, requestHash: hashText(exactRequest), exactRequest,
    idempotencyKey: idempotencyDigest, inputHash: inputDigest, createdAt: now, expiresAt: expires * 1000, status: 'queued',
  };
}
