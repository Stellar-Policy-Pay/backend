import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';
import { createApp } from './app.js';
import { ConfigError, readConfig } from './config.js';
import { createGovernance } from './genlayer.js';
import { OwnerOperations } from './owner.js';
import { createHttpServer } from './server.js';
import { createStellar } from './stellar.js';
import { MongoStore } from './store.js';
import { PaymentWorker } from './worker.js';

const report = (reference: string, code: string) => console.error(JSON.stringify({ reference, code }));

async function main() {
  const config = readConfig(process.env);
  const stellar = createStellar(config.stellar);
  const governance = createGovernance(config.genlayer);
  let store: MongoStore;
  try {
    store = new MongoStore(config.mongo.uri, config.mongo.database, config.mongo.collection);
    await store.connect();
  } catch { throw new ConfigError('Could not connect to the configured MongoDB database.'); }

  const owners = new OwnerOperations(store, stellar, Date.now, report);
  const worker = new PaymentWorker(store, stellar, governance, Date.now, report);
  const server = createHttpServer(createApp({ store, stellar, owners, appOrigin: config.appOrigin, report }));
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
      const results = await Promise.allSettled([worker.runOnce(), owners.runPending()]);
      for (const result of results) if (result.status === 'rejected') report('worker', 'RECONCILIATION_RETRY');
      const payment = results[0];
      const idle = payment.status !== 'fulfilled' || !payment.value;
      await wait(idle ? 5000 : 1000, undefined, { signal: abort.signal }).catch(() => {});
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
