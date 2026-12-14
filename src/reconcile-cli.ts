import { ConfigError, readConfig } from './config.js';
import { createGovernance } from './genlayer.js';
import { runReconciliation } from './reconcile-loop.js';
import { createReconciliation } from './reconciliation.js';
import { createStellar } from './stellar.js';
import { MongoStore } from './store.js';

async function main() {
  const config = readConfig(process.env);
  const store = new MongoStore(config.mongo.uri, config.mongo.database, config.mongo.collection);
  const abort = new AbortController();
  const shutdown = () => abort.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  try {
    try {
      await store.connect();
    } catch {
      throw new ConfigError('Could not connect to the configured MongoDB database.');
    }
    const stellar = createStellar(config.stellar);
    const governance = createGovernance(config.genlayer);
    const { reconcile } = createReconciliation(store, stellar, governance, config, (_reference, code) => {
      console.error(JSON.stringify({ code }));
    });
    const status = await runReconciliation(reconcile, { signal: abort.signal });
    console.log(JSON.stringify({ status }));
  } finally {
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
    await store.close();
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof ConfigError ? error.message : 'Stellar Policy Pay reconciliation failed.');
  process.exitCode = 1;
});
