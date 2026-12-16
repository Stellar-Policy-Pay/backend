import { send } from '@vercel/queue';
import { createApp } from './app.js';
import { readConfig } from './config.js';
import { createGovernance } from './genlayer.js';
import { createGitHubWake } from './github-wake.js';
import { createReconciliation } from './reconciliation.js';
import { createStellar } from './stellar.js';
import { MongoStore } from './store.js';
import { registerTelegramCommands } from './telegram.js';

const topic = 'stellar-payments';
const report = (reference: string, code: string) => console.error(JSON.stringify({ reference, code }));

export async function wakeWorker() {
  await send(topic, {}, { delaySeconds: 4, idempotencyKey: 'wake-' + Math.floor(Date.now() / 4000) });
}

async function connect() {
  const config = readConfig(process.env);
  if (config.telegram?.token)
    void registerTelegramCommands(config.telegram.token).catch(() => report('telegram', 'TELEGRAM_COMMANDS_FAILED'));
  const stellar = createStellar(config.stellar);
  const governance = createGovernance(config.genlayer);
  const store = new MongoStore(config.mongo.uri, config.mongo.database, config.mongo.collection);
  try {
    await store.connect();
  } catch (error) {
    await store.close();
    throw error;
  }
  const runtime = createReconciliation(store, stellar, governance, config, report);
  const githubWake = config.githubWake ? createGitHubWake(config.githubWake) : undefined;
  const wake = githubWake ? async () => {
    const [queued, dispatched] = await Promise.allSettled([wakeWorker(), githubWake()]);
    if (queued.status === 'rejected') report('wake', 'VERCEL_QUEUE_WAKE_FAILED');
    if (dispatched.status === 'rejected') report('wake', 'GITHUB_ACTIONS_WAKE_FAILED');
    if (queued.status === 'rejected' && dispatched.status === 'rejected') throw new Error('Neither worker wake was accepted.');
  } : wakeWorker;
  // Prefer the Vercel queue so a missing GitHub workflow token cannot drop bot
  // replies. Fall back to the GitHub dispatcher only when the backend has no
  // bot token of its own.
  const wakeTelegram = config.telegram?.token ? wakeWorker
    : config.githubWake ? createGitHubWake(config.githubWake, { coalesce: false }) : undefined;
  const app = createApp({ ...runtime, store, stellar, appOrigin: config.appOrigin, frontendProxyToken: config.frontendProxyToken,
    report, wakeWorker: wake,
    telegram: config.telegram ? runtime.telegram : undefined, wakeTelegram });
  return { app, reconcile: runtime.reconcile };
}

let runtime: ReturnType<typeof connect> | undefined;
export function hostedRuntime() {
  runtime ??= connect().catch(error => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}
