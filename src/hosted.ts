import { send } from '@vercel/queue';
import { createApp } from './app.js';
import { readConfig } from './config.js';
import { unresolved } from './domain.js';
import { createGovernance } from './genlayer.js';
import { OwnerOperations } from './owner.js';
import { createStellar } from './stellar.js';
import { MongoStore } from './store.js';
import { PaymentWorker } from './worker.js';

const topic = 'stellar-payments';
const report = (reference: string, code: string) => console.error(JSON.stringify({ reference, code }));

export async function wakeWorker() {
  await send(topic, {}, { delaySeconds: 4, idempotencyKey: 'wake-' + Math.floor(Date.now() / 4000) });
}

async function connect() {
  const config = readConfig(process.env);
  const stellar = createStellar(config.stellar);
  const governance = createGovernance(config.genlayer);
  const store = new MongoStore(config.mongo.uri, config.mongo.database, config.mongo.collection);
  try {
    await store.connect();
  } catch (error) {
    await store.close();
    throw error;
  }
  const owners = new OwnerOperations(store, stellar, Date.now, report);
  const worker = new PaymentWorker(store, stellar, governance, Date.now, report);
  const app = createApp({ store, stellar, owners, appOrigin: config.appOrigin, report, wakeWorker });
  return {
    app,
    async reconcile() {
      await Promise.all([worker.runOnce(), owners.runPending()]);
      const state = await store.read();
      return state.payments.some(unresolved) || state.operations.some(operation => operation.status === 'pending');
    },
  };
}

let runtime: ReturnType<typeof connect> | undefined;
export function hostedRuntime() {
  runtime ??= connect().catch(error => {
    runtime = undefined;
    throw error;
  });
  return runtime;
}
