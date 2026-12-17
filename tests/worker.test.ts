import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { parsePolicy, USDC_CONTRACT, type VaultSnapshot } from '../src/domain.js';
import type { Governance } from '../src/genlayer.js';
import { Payments } from '../src/payments.js';
import { HISTORY_AGE, MemoryStore } from '../src/store.js';
import { PaymentWorker } from '../src/worker.js';
import type { Settlement, StellarJournal } from '../src/stellar-port.js';

const vaultId = USDC_CONTRACT;
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const input = { recipient: owner, amount: '7.12', service: 'Research', purpose: 'Read the market report', idempotencyKey: 'report-1' };

async function fixture(recipients = [owner]) {
  let time = Date.parse('2026-11-28T20:00:00Z');
  const now = () => time;
  const advance = (ms = 15_000) => { time += ms; };
  const policy = parsePolicy({ mandate: 'Purchase market reports.', perPayment: '10', weekly: '20', lifetime: '30', validUntil: '2027-06-01T00:00:00Z', recipients }, now());
  let snapshot: VaultSnapshot = { owner, executor, token: USDC_CONTRACT, policy, policyVersion: 1, active: true, paused: false, week: 2969, balance: '500000000', weeklySpent: '0', totalSpent: '0' };
  let onSnapshot: (() => Promise<unknown>) | undefined;
  const store = new MemoryStore({ vaults: [{ id: vaultId, name: 'Research agent', owner, policy, policyVersion: 1 }] });
  const stellarJournal: StellarJournal = { hash: 'a'.repeat(64), signedXdr: 'recorded-stellar-xdr', maxTime: Math.floor(time / 1000) + 300, preparedLedger: 400 };
  const submitted: string[] = [];
  let sendsInterrupted = false;
  let transferProof = true;
  const settlement: Settlement = {
    executor,
    async snapshot() { await onSnapshot?.(); return snapshot; },
    async preparePayment() { return stellarJournal; },
    async send(journal) {
      expect((await store.read()).payments[0]?.settlement).toEqual(journal);
      submitted.push(journal.signedXdr);
      if (sendsInterrupted) { sendsInterrupted = false; throw new Error('interrupted broadcast'); }
    },
    async inspectPayment() { return submitted.length > 1 ? transferProof ? 'settled' : 'verification_failed' : 'missing'; },
  };
  const writes = new Map<string, string>();
  const journals = new Map<string, { method: string; args: (string | number | bigint)[] }>();
  let brokenDecision = false;
  let decisionStatus = 'approved';
  let stalled = false;
  const apply = (journal: {reference: string; rawTransaction: string}) => {
    const {method, args} = journals.get(journal.reference)!;
    if (method === 'register_policy') {
      const [treasury_id, agent_id, policy_version, mandate_hash, text] = args;
      writes.set(String(treasury_id) + ':' + String(agent_id) + ':' + String(policy_version), JSON.stringify({treasury_id, agent_id, policy_version, mandate_hash, text}));
    } else {
      const [request_id, policy_key, request_hash, exactRequest] = args;
      const { mandate_hash, policy_version } = JSON.parse(String(exactRequest));
      writes.set(String(request_id), JSON.stringify({request_id, policy_key, request_hash: brokenDecision ? '0x' + '0'.repeat(64) : request_hash, mandate_hash, policy_version, status: decisionStatus, reason: 'Matches the mandate.'}));
    }
  };
  const governance: Governance = {
    async submit(method, args, persist) {
      const reference = '0x' + String(journals.size + 1).padStart(64, '0');
      const journal = { reference, rawTransaction: 'prepared-' + reference };
      await persist(journal);
      journals.set(reference, { method, args });
      if (!stalled) apply(journal);
    },
    async inspect(reference) { return journals.has(reference) && !stalled ? 'succeeded' : 'missing'; },
    async rebroadcast(journal) { if (!stalled) apply(journal); },
    async read(_method, key) { return writes.get(key) ?? ''; },
  };
  const payments = new Payments(store, settlement, now);
  const apiKey = await payments.issueKey(owner, vaultId);
  const create = (value = input) => payments.create(apiKey, value);
  const view = async (payment: {id: string}) => payments.get(apiKey, payment.id);
  const worker = () => new PaymentWorker(store, settlement, governance, now, () => {});
  const drain = async (steps = 12) => {
    for (let i = 0; i < steps; i++) { await worker().runOnce(); advance(); }
  };
  return { create, view, payments, apiKey, drain, store, worker, advance, submitted, input,
    interrupt: () => { sendsInterrupted = true; },
    badDecision: () => { brokenDecision = true; },
    noProof: () => { transferProof = false; },
    deny: (status: string) => { decisionStatus = status; },
    stall: (value: boolean) => { stalled = value; },
    beforeSnapshot: (hook: () => Promise<unknown>) => { onSnapshot = hook; },
    changeSnapshot: (change: Partial<VaultSnapshot>) => { snapshot = { ...snapshot, ...change }; },
  };
}

test('a restarted worker replays the exact persisted payout after a broadcast interruption', async () => {
  const f = await fixture();
  const payment = await f.create();
  f.interrupt();
  await f.drain();
  expect(f.submitted).toEqual(['recorded-stellar-xdr', 'recorded-stellar-xdr']);
  expect(await f.view(payment)).toMatchObject({ status: 'settled', decision: 'approved', amountUnits: '71200000', transactionHash: 'a'.repeat(64) });
  expect(await f.view(payment)).not.toHaveProperty('settlement');
});

test('concurrent payments reserve the same weekly budget and normalized retries retain their identity', async () => {
  const f = await fixture();
  const requests = ['first', 'second', 'third'].map(idempotencyKey => f.create({ ...f.input, idempotencyKey }));
  const results = await Promise.allSettled(requests);
  expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(2);
  expect(results.filter(result => result.status === 'rejected')).toEqual([expect.objectContaining({ reason: expect.objectContaining({ code: 'WEEKLY_BUDGET' }) })]);
  const original = await requests[0]!;
  expect((await f.create({ ...f.input, amount: '7.1200000', idempotencyKey: 'first' })).id).toBe(original.id);
  await expect(f.create({ ...f.input, amount: '7.13', idempotencyKey: 'first' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
});

test('rejects a vault as its own merchant before charging any budget or starting review', async () => {
  const f = await fixture([owner, vaultId]);
  await expect(f.create({ ...input, recipient: vaultId })).rejects.toMatchObject({ code: 'RECIPIENT_DENIED' });
  expect((await f.store.read()).payments).toEqual([]);
  expect(await f.worker().runOnce()).toBe(false);
});

test('a pruned payment stays recoverable and request IDs bind to the policy, key, and idempotency key', async () => {
  const f = await fixture();
  const payment = await f.create();
  await f.drain();
  expect(await f.view(payment)).toMatchObject({ status: 'settled' });

  f.advance(HISTORY_AGE + 1);
  await f.worker().runOnce();
  const rotated = await f.payments.issueKey(owner, vaultId);
  await expect(f.payments.get(rotated, payment.id)).rejects.toMatchObject({ code: 'PAYMENT_NOT_FOUND' });
  const retry = await f.payments.create(rotated, input);
  expect(retry.id).not.toBe(payment.id);

  const otherVaultId = StrKey.encodeContract(Buffer.alloc(32, 17));
  await f.store.update(state => ({ ...state, vaults: [...state.vaults, { ...state.vaults[0]!, id: otherVaultId, keyDigest: undefined }] }));
  const otherKey = await f.payments.issueKey(owner, otherVaultId);
  const otherPayment = await f.payments.create(otherKey, input);
  expect(otherPayment.id).not.toBe(payment.id);
});

test('admission retains a reservation for a payout finalized while its chain snapshot is in flight', async () => {
  const f = await fixture();
  const first = await f.create();
  await f.create({ ...input, idempotencyKey: 'report-2' });
  f.beforeSnapshot(() => f.store.update(state => ({ ...state, payments: state.payments.map(p => p.id === first.id
    ? { ...p, status: 'settled', transactionHash: 'a'.repeat(64) } : p) })));
  await expect(f.create({ ...input, idempotencyKey: 'report-3' })).rejects.toMatchObject({ code: 'WEEKLY_BUDGET' });
});

test.each(['rejected', 'needs_information'])('a finalized %s decision cannot trigger a Stellar payout', async verdict => {
  const f = await fixture();
  const payment = await f.create();
  f.deny(verdict);
  await f.drain();
  const view = await f.view(payment);
  expect(view).toMatchObject({ status: verdict, decision: verdict });
  expect(view).toMatchObject({ reason: 'Matches the mandate.' });
  expect(view.transactionHash).toBeUndefined();
  expect(f.submitted).toHaveLength(0);
});

test('a mismatched finalized approval fails closed and never reaches the vault', async () => {
  const f = await fixture();
  const payment = await f.create();
  f.badDecision();
  await f.drain();
  expect(await f.view(payment)).toMatchObject({ status: 'failed' });
  expect(f.submitted).toHaveLength(0);
});

test('a policy version that changes after approval stops settlement', async () => {
  const f = await fixture();
  const payment = await f.create();
  await f.drain(4);
  expect(await f.view(payment)).toMatchObject({ status: 'approved' });
  f.changeSnapshot({ policyVersion: 2 });
  await f.drain();
  expect(await f.view(payment)).toMatchObject({ status: 'failed', decision: 'approved' });
  expect(f.submitted).toHaveLength(0);
});

test('an expired request drains its signed governance write without paying', async () => {
  const f = await fixture();
  const payment = await f.create();
  f.stall(true);
  await f.drain(3);
  expect(await f.view(payment)).toMatchObject({ status: 'evaluating' });
  const journal = (await f.store.read()).payments[0]?.registration;
  f.advance(3_600_001);
  await f.drain(1);
  expect(await f.view(payment)).toMatchObject({ status: 'expired' });
  expect((await f.store.read()).payments[0]?.registration).toEqual(journal);
  f.stall(false);
  await f.drain();
  expect(await f.view(payment)).toMatchObject({ status: 'expired' });
  expect((await f.store.read()).payments[0]?.registration).toBeUndefined();
  expect(f.submitted).toHaveLength(0);
});

test('a Stellar success without matching receipt evidence is terminal and retains its transaction hash', async () => {
  const f = await fixture();
  f.noProof();
  const payment = await f.create();
  await f.drain();
  expect(await f.view(payment)).toMatchObject({ status: 'verification_failed', transactionHash: 'a'.repeat(64) });
  expect(f.submitted).toHaveLength(2);
});
