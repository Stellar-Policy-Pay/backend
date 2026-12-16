import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from './app.js';
import { ConfigError, readConfig } from './config.js';
import { createGovernance } from './genlayer.js';
import { createGitHubWake } from './github-wake.js';
import { createReconciliation } from './reconciliation.js';
import { createHttpServer } from './server.js';
import { createStellar } from './stellar.js';
import { MongoStore } from './store.js';
import { registerTelegramCommands } from './telegram.js';

const report = (reference: string, code: string) => console.error(JSON.stringify({ reference, code }));

async function main() {
  const config = readConfig(process.env);
  if (config.telegram?.token)
    void registerTelegramCommands(config.telegram.token).catch(() => report('telegram', 'TELEGRAM_COMMANDS_FAILED'));
  const stellar = createStellar(config.stellar);
  const governance = createGovernance(config.genlayer);
  let store: MongoStore;
  try {
    store = new MongoStore(config.mongo.uri, config.mongo.database, config.mongo.collection);
    await store.connect();
  } catch { throw new ConfigError('Could not connect to the configured MongoDB database.'); }

  const runtime = createReconciliation(store, stellar, governance, config, report);
  const wakeWorker = config.githubWake ? createGitHubWake(config.githubWake) : undefined;
  const wakeTelegram = config.githubWake ? createGitHubWake(config.githubWake, { coalesce: false }) : undefined;
  const server = createHttpServer(createApp({ ...runtime, store, stellar, appOrigin: config.appOrigin, frontendProxyToken: config.frontendProxyToken,
    report, wakeWorker,
    telegram: wakeTelegram || config.telegram?.token ? runtime.telegram : undefined, wakeTelegram }));
  const abort = new AbortController();
  const shutdown = () => abort.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  try {
    const ready = once(server, 'listening');
    server.listen(config.port, config.host);
    await ready;
    console.log(`Stellar Policy Pay listening on ${config.host}:${config.port}`);
    while (!abort.signal.aborted) {
      const pending = await runtime.reconcile().catch(() => {
        report('worker', 'RECONCILIATION_RETRY');
        return false;
      });
      await wait(pending ? 1000 : 5000, undefined, { signal: abort.signal }).catch(() => {});
    }
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    const deadline = setTimeout(() => server.closeAllConnections(), 10_000).unref();
    await new Promise<void>(resolve => server.close(() => resolve()));
    clearTimeout(deadline);
    await store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : 'Stellar Policy Pay backend failed to start.');
  process.exitCode = 1;
});
