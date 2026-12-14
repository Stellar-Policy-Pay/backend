import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { NETWORK, USDC_CONTRACT, hashText, parsePolicy } from '../src/domain.js';
import { Payments } from '../src/payments.js';
import type { Settlement } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';
import { PaymentWorker } from '../src/worker.js';

const now = () => Date.parse('2026-12-16T12:00:00Z');
const merchant = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 2)).publicKey();
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey();
const vaultId = StrKey.encodeContract(Buffer.alloc(32, 4));
const owner = StrKey.encodeContract(Buffer.alloc(32, 5));
const apiKey = 'spp_' + 'a'.repeat(43);
const transactionHash = '12'.repeat(32);
const input = {
  checkout: { resource: { url: 'https://merchant.example/data' }, requirements: { scheme: 'exact', network: NETWORK,
    asset: USDC_CONTRACT, payTo: merchant, amount: '100000', maxTimeoutSeconds: 300, extra: { areFeesSponsored: true } } },
  service: 'Market reports', purpose: 'Purchase an approved market report', idempotencyKey: 'invoice-1',
};

test('a finalized x402 request authorizes a single transfer without using the legacy direct payout', async () => {
  const policy = parsePolicy({ mandate: 'Pay for approved market reports.', perPayment: '0.01', daily: '0.02', weekly: '1', lifetime: '5',
    recipients: [merchant], validUntil: '2026-12-30T00:00:00Z' }, now());
  const store = new MemoryStore({ vaults: [{ id: vaultId, name: 'Data agent', owner, policy, policyVersion: 1, keyDigest: hashText(apiKey) }] });
  const chain: Settlement = {
    executor,
    async snapshot() {
      return { owner, executor, token: USDC_CONTRACT, policy, policyVersion: 1, active: true, paused: false, week: 2972, day: 20803,
        weeklySpent: '0', dailySpent: '0', totalSpent: '0', balance: '30000000' };
    },
    async preparePayment() { throw new Error('No direct payout should be prepared for a merchant checkout.'); },
    async send() { throw new Error('The merchant facilitator will submit the transfer.'); },
    async inspectPayment() { throw new Error('No direct payout receipt should be inspected.'); },
    async prepareX402() { return { transaction: 'sample-unsigned-merchant-envelope', authEntry: 'sample-authorization', validUntil: now() / 1000 + 300 }; },
    async inspectX402(_payment, hash) { return hash === transactionHash ? 'settled' : 'verification_failed'; },
  };
  const payments = new Payments(store, chain, now);
  const request = await payments.createX402(apiKey, input);
  expect(request).toMatchObject({ status: 'queued', amount: '0.01' });
  expect((await payments.getX402(apiKey, request.id)).payload).toBeUndefined();
  await store.update(state => ({ ...state, payments: state.payments.map(payment => ({ ...payment, status: 'approved',
    decision: 'approved', genlayerHash: '0x' + '45'.repeat(32) })) }));
  const worker = new PaymentWorker(store, chain, {} as ConstructorParameters<typeof PaymentWorker>[2], now);
  await worker.runOnce();
  expect(await payments.getX402(apiKey, request.id)).toMatchObject({ status: 'awaiting_settlement',
    payload: { x402Version: 2, accepted: input.checkout.requirements, payload: { transaction: 'sample-unsigned-merchant-envelope' } } });
  await expect(payments.confirmX402(apiKey, request.id, { transactionHash: '13'.repeat(32) }))
    .rejects.toMatchObject({ code: 'PAYMENT_RECEIPT_MISMATCH' });
  await expect(payments.confirmX402(apiKey, request.id, { transactionHash }))
    .resolves.toMatchObject({ status: 'settled', transactionHash });
  await expect(payments.confirmX402(apiKey, request.id, { transactionHash }))
    .resolves.toMatchObject({ status: 'settled', transactionHash });
});

test('the worker checks an expired x402 authorization for payment before marking it expired', async () => {
  const payment = {
    id: '0x' + '31'.repeat(32), vaultId, recipient: merchant, amountUnits: '100000', service: 'Data', purpose: 'Approved data',
    policyVersion: 1, mandateHash: '0x' + '23'.repeat(32), requestHash: '0x' + '36'.repeat(32),
    idempotencyKey: 'invoice', inputHash: '0x' + '47'.repeat(32), createdAt: now() - 300_000, expiresAt: now() - 30_000,
    status: 'awaiting_settlement' as const, decision: 'approved' as const, checkout: input.checkout as NonNullable<
      Parameters<NonNullable<Settlement['recoverX402']>>[0]['checkout']>,
    x402Authorization: { transaction: 'envelope-with-approved-authorization', authEntry: 'signed-entry', validUntil: now() / 1000 - 20 },
  };
  const store = new MemoryStore({ payments: [payment] });
  const chain = { recoverX402: async ({ id }: { id: string }) => id === payment.id ? transactionHash : undefined } as unknown as Settlement;
  const worker = new PaymentWorker(store, chain, {} as ConstructorParameters<typeof PaymentWorker>[2], now);
  expect(await worker.runOnce()).toBe(true);
  expect((await store.read()).payments[0]).toMatchObject({ status: 'settled', transactionHash });
});

test('the worker saves an incomplete x402 scan and resumes it after the authorization expires', async () => {
  let time = now();
  const continuation = { cursor: 'next-receipts', startLedger: 1100 };
  const store = new MemoryStore({ payments: [{
    id: '0x' + '31'.repeat(32), vaultId, recipient: merchant, amountUnits: '100000', service: 'Data', purpose: 'Approved data',
    policyVersion: 1, mandateHash: '0x' + '23'.repeat(32), requestHash: '0x' + '36'.repeat(32),
    idempotencyKey: 'invoice', inputHash: '0x' + '47'.repeat(32), createdAt: time - 300_000, expiresAt: time - 30_000,
    status: 'awaiting_settlement', x402Authorization: { transaction: 'envelope', authEntry: 'signed-entry', validUntil: time / 1000 - 20 },
  }] });
  const chain = { async recoverX402(payment: { x402RecoveryCursor?: typeof continuation }) {
    if (!payment.x402RecoveryCursor) return continuation;
    expect(payment.x402RecoveryCursor).toEqual(continuation);
    return transactionHash;
  } } as unknown as Settlement;

  const worker = new PaymentWorker(store, chain, {} as ConstructorParameters<typeof PaymentWorker>[2], () => time);
  expect(await worker.runOnce()).toBe(true);
  expect((await store.read()).payments[0]).toMatchObject({ status: 'awaiting_settlement', x402RecoveryCursor: continuation });

  time += 32_000;
  const resumed = new PaymentWorker(store, chain, {} as ConstructorParameters<typeof PaymentWorker>[2], () => time);
  expect(await resumed.runOnce()).toBe(true);
  expect((await store.read()).payments[0]).toMatchObject({ status: 'settled', transactionHash, x402RecoveryCursor: undefined });
});
