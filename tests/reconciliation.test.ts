import { setImmediate } from 'node:timers/promises';
import { afterEach, expect, test, vi } from 'vitest';
import type { readConfig } from '../src/config.js';
import type { Governance } from '../src/genlayer.js';
import { Passkeys } from '../src/passkeys.js';
import { createReconciliation } from '../src/reconciliation.js';
import type { createStellar } from '../src/stellar.js';
import { MemoryStore } from '../src/store.js';
import { PaymentWorker } from '../src/worker.js';

afterEach(() => { vi.restoreAllMocks(); });

test('a failed passkey run lets payments finish and preserves the retry', async () => {
  let finishPayment!: () => void;
  const payment = new Promise<boolean>(resolve => {
    finishPayment = () => resolve(false);
  });
  const runPayments = vi.spyOn(PaymentWorker.prototype, 'runOnce').mockReturnValue(payment);
  vi.spyOn(Passkeys.prototype, 'runPending').mockRejectedValueOnce(new Error('RPC interruption'));
  const stellar = { passkeyChain: { deployerAddress: 'test-deployer' } } as unknown as ReturnType<typeof createStellar>;
  const config = { appOrigin: 'https://pay.example', cctp: { directions: new Set(), relayer: {} } } as ReturnType<typeof readConfig>;
  const report = vi.fn();
  const runtime = createReconciliation(new MemoryStore(), stellar, {} as Governance, config, report);
  const result = runtime.reconcile();
  const settled = vi.fn();
  void result.then(settled, settled);
  try {
    await setImmediate();
    expect(runPayments).toHaveBeenCalledOnce();
    expect(settled).not.toHaveBeenCalled();
  } finally {
    finishPayment();
  }
  await expect(result).resolves.toBe(true);
  expect(report).toHaveBeenCalledWith('passkeys', 'RECONCILIATION_FAILED');
  await expect(runtime.reconcile()).resolves.toBe(false);
});
