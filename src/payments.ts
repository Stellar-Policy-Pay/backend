import { z } from 'zod';
import {
  AppError, NETWORK, USDC_CONTRACT, amountSchema, amountUnits, displayAmount, hash32, hashText, parse, paymentView, pending,
  recipientAddress, samePolicy, secret, wellFormedText, type Payment, type Policy, type Vault, type VaultSnapshot,
} from './domain.js';
import type { Settlement } from './stellar-port.js';
import { assertStorageCapacity, prune, type AtomicStore, type State } from './store.js';
import { x402CheckoutSchema, type X402Checkout } from './x402.js';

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
const x402RequestSchema = paymentRequestSchema.omit({ recipient: true, amount: true }).extend({ checkout: x402CheckoutSchema });
const receiptSchema = z.strictObject({ transactionHash: z.string().regex(/^[a-f0-9]{64}$/) });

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

export function assertLimits(vaultId: string, snapshot: VaultSnapshot, recipient: string, units: string, payments: Payment[]) {
  const value = BigInt(units);
  const { policy } = snapshot;
  const reserved = payments.reduce((total, payment) => total + BigInt(payment.amountUnits), 0n);
  const spent = BigInt(snapshot.weeklySpent);
  if (recipient === vaultId)
    throw new AppError('RECIPIENT_DENIED', 'Choose a merchant address other than this vault.', 409);
  if (!policy.recipients.includes(recipient))
    throw new AppError('RECIPIENT_DENIED', 'The recipient is outside the mandate allowlist.', 409);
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

const preflightSchema = z.strictObject({ recipient: recipientAddress, amount: amountSchema });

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
  };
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

  async list(apiKey: string, limit?: number) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
    return state.payments.filter(payment => payment.vaultId === vault.id).toReversed().slice(0, limit).map(payment => paymentView(payment));
  }

  async get(apiKey: string, rawId: string) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
    const id = parse(hash32, rawId);
    const payment = state.payments.find(entry => entry.id === id && entry.vaultId === vault.id);
    if (!payment) throw new AppError('PAYMENT_NOT_FOUND', 'This payment request was not found.', 404);
    return paymentView(payment);
  }

  async profile(apiKey: string) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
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
      synchronized: snapshot.policyVersion === vault.policyVersion && samePolicy(vault.policy, snapshot.policy),
    };
  }

  async stats(apiKey: string) {
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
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
    const { recipient, amount } = parse(preflightSchema, input);
    const state = await this.store.read();
    const vault = agentVault(state, apiKeyDigest(apiKey));
    const snapshot = await this.stellar.snapshot(vault.id);
    assertPaymentAuthority(vault, snapshot, this.stellar.executor, this.now());
    const units = BigInt(amountUnits(amount));
    const issues: Array<{ code: string; message: string }> = [];
    const allowlisted = snapshot.policy.recipients.includes(recipient);
    if (!allowlisted) issues.push({ code: 'RECIPIENT_DENIED', message: 'The recipient is outside the mandate allowlist.' });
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
    try { await this.stellar.assertRecipientReady?.(recipient); }
    catch (error) {
      if (error instanceof AppError) issues.push({ code: error.code, message: error.message });
      else throw error;
    }
    const perPaymentRemaining = BigInt(snapshot.policy.perPaymentUnits) > units ? BigInt(snapshot.policy.perPaymentUnits) - units : 0n;
    return {
      ready: issues.length === 0,
      recipient,
      amount,
      amountUnits: units.toString(),
      allowlisted,
      recipientReady: !issues.some(issue => issue.code.startsWith('RECIPIENT_')),
      balance: displayAmount(snapshot.balance),
      perPaymentRemaining: displayAmount(perPaymentRemaining.toString()),
      policyVersion: snapshot.policyVersion,
      issues,
    };
  }

  async createX402(apiKey: string, input: unknown) {
    const { checkout, ...fields } = parse(x402RequestSchema, input);
    return this.create(apiKey, { ...fields, amount: displayAmount(checkout.requirements.amount), recipient: checkout.requirements.payTo }, checkout);
  }

  private checkoutPayment(state: State, apiKey: string, rawId: string) {
    const id = parse(hash32, rawId);
    const vault = agentVault(state, apiKeyDigest(apiKey));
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

  async create(apiKey: string, input: unknown, checkout?: X402Checkout) {
    const keyDigest = apiKeyDigest(apiKey);
    const state = await this.store.read();
    const vault = agentVault(state, keyDigest);
    const { recipient, amount, service, purpose, evidence = '', idempotencyKey } = parse(paymentRequestSchema, input);
    const units = amountUnits(amount);
    const idempotencyDigest = hashText(idempotencyKey);
    const id = hashText(JSON.stringify([NETWORK, vault.id, idempotencyDigest]));
    if (checkout && (!vault.policy.dailyUnits || !this.stellar.prepareX402))
      throw new AppError('X402_REQUIRES_PASSKEY', 'Create a passkey vault before authorizing an x402 checkout.', 409);
    const inputDigest = hashText(JSON.stringify({ recipient, units, service, purpose, evidence, ...(checkout ? { checkout } : {}) }));
    const findDuplicate = (s: State) => s.payments.find(p => p.vaultId === vault.id && p.idempotencyKey === idempotencyDigest);
    const prior = findDuplicate(state);
    if (prior) return duplicate(prior, inputDigest);

    const seenSettlements = new Set(state.payments.filter(p => p.vaultId === vault.id && mayHaveSettled(p)).map(p => p.id));
    const snapshot = await this.stellar.snapshot(vault.id);
    await this.stellar.assertRecipientReady?.(recipient);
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
      assertLimits(active.id, snapshot, recipient, units, reserved);
      const payment = bindRequest(active, { id, recipient, units, service, purpose, evidence, idempotencyDigest, inputDigest, now, checkout });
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
  checkout?: X402Checkout;
}): Payment {
  const { id, recipient, units, service, purpose, evidence, idempotencyDigest, inputDigest, now, checkout } = input;
  const expires = Math.min(vault.policy.validUntil, Math.floor((now + REQUEST_AGE) / 1000));
  const exactRequest = JSON.stringify({
    network: NETWORK, treasury_id: vault.id, agent_id: vault.id, policy_version: vault.policyVersion,
    mandate_hash: vault.policy.mandateHash, asset: USDC_CONTRACT, amount_units: units,
    recipient, expires_at: expires, service, purpose,
    evidence: checkout ? `${evidence}\nMerchant checkout ${JSON.stringify(checkout)}`.trim() : evidence,
  });
  if (Buffer.byteLength(exactRequest, 'utf8') > 12_000)
    throw new AppError('REQUEST_TOO_LARGE', 'The payment context exceeds 12,000 UTF-8 bytes. Shorten the service, purpose, or evidence.');
  return {
    id, vaultId: vault.id, recipient, amountUnits: units, service, purpose, policyVersion: vault.policyVersion,
    mandateHash: vault.policy.mandateHash, requestHash: hashText(exactRequest), exactRequest,
    idempotencyKey: idempotencyDigest, inputHash: inputDigest, createdAt: now, expiresAt: expires * 1000, status: 'queued',
    ...(checkout ? { checkout } : {}),
  };
}
