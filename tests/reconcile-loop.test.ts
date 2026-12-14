import { describe, expect, it, vi } from 'vitest';
import { unresolved, USDC_CONTRACT } from '../src/domain.js';
import { runReconciliation } from '../src/reconcile-loop.js';
import { MemoryStore } from '../src/store.js';
import { PaymentWorker } from '../src/worker.js';

describe('reconciliation runner', () => {
  it('reuses the reconciler until it reports that the durable work has cleared', async () => {
    let now = 0;
    const reconcile = vi.fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true).mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const wait = vi.fn(async (duration: number) => { now += duration; });
    await expect(runReconciliation(reconcile, { now: () => now, wait })).resolves.toBe('idle');
    expect(reconcile).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls).toEqual([[8000, undefined], [8000, undefined]]);
  });

  it('leaves outstanding work for a future invocation when the runtime reaches its deadline', async () => {
    let now = 0;
    const reconcile = vi.fn(async () => true);
    const wait = vi.fn(async (duration: number) => { now += duration; });
    await expect(runReconciliation(reconcile, { now: () => now, durationMs: 10_000, wait }))
      .resolves.toBe('pending');
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(wait.mock.calls).toEqual([[8000, undefined], [2000, undefined]]);
  });

  it('honors a shutdown signal and preserves the in-progress work', async () => {
    const abort = new AbortController();
    const reconcile = vi.fn(async () => true);
    const wait = vi.fn(async (_duration: number, signal?: AbortSignal) => {
      expect(signal).toBe(abort.signal);
      abort.abort();
      throw new Error('aborted timer');
    });
    await expect(runReconciliation(reconcile, { signal: abort.signal, wait })).resolves.toBe('stopped');
    expect(reconcile).toHaveBeenCalledTimes(1);
  });

  it('resumes the same durable payment after an earlier runner stops with a held lease', async () => {
    let now = 0;
    const hash = '0x' + '0'.repeat(64);
    const store = new MemoryStore({
      payments: [{
        id: hash, vaultId: USDC_CONTRACT, recipient: USDC_CONTRACT, amountUnits: '1',
        service: 'Research', purpose: 'Test reconciliation', policyVersion: 1, mandateHash: hash,
        requestHash: hash, idempotencyKey: 'pending-work', inputHash: hash, createdAt: 0,
        expiresAt: 600, status: 'queued',
      }],
      workerLease: { token: ['earlier', 'worker', 'test', 'lease'].join('-'), expiresAt: 1000 },
    });
    const noNetwork = vi.fn(async () => { throw new Error('This payment has expired.'); });
    const makeReconciler = () => {
      const worker = new PaymentWorker(
        store,
        { executor: USDC_CONTRACT, snapshot: noNetwork, preparePayment: noNetwork, send: noNetwork, inspectPayment: noNetwork },
        { submit: noNetwork, inspect: noNetwork, rebroadcast: noNetwork, read: noNetwork },
        () => now,
      );
      return async () => {
        await worker.runOnce();
        return (await store.read()).payments.some(unresolved);
      };
    };
    const options = { durationMs: 500, now: () => now, wait: async (ms: number) => { now += ms; } };

    await expect(runReconciliation(makeReconciler(), options)).resolves.toBe('pending');
    expect((await store.read()).payments[0]?.status).toBe('queued');
    now = 1000;
    await expect(runReconciliation(makeReconciler(), options)).resolves.toBe('idle');
    expect((await store.read()).payments[0]?.status).toBe('expired');
    expect(noNetwork).not.toHaveBeenCalled();
  });
});
