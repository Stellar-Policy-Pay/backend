import { setTimeout as sleep } from 'node:timers/promises';

const INTERVAL_MS = 8_000;
const DURATION_MS = 180_000;

type RunOptions = {
  durationMs?: number;
  signal?: AbortSignal;
  now?: () => number;
  wait?: (durationMs: number, signal?: AbortSignal) => Promise<void>;
};

export async function runReconciliation(
  reconcile: () => Promise<boolean>,
  {
    durationMs = DURATION_MS,
    signal,
    now = () => performance.now(),
    wait = (duration, abort) => sleep(duration, undefined, { signal: abort }),
  }: RunOptions = {},
): Promise<'idle' | 'pending' | 'stopped'> {
  const deadline = now() + durationMs;
  while (!signal?.aborted && now() < deadline) {
    if (!await reconcile()) return 'idle';
    const remaining = deadline - now();
    if (remaining <= 0 || signal?.aborted) break;
    try {
      await wait(Math.min(INTERVAL_MS, remaining), signal);
    } catch (error) {
      if (!signal?.aborted) throw error;
    }
  }
  return signal?.aborted ? 'stopped' : 'pending';
}
