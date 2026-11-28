import { beforeEach, expect, test, vi } from 'vitest';
import type { State } from '../src/store.js';

const db = vi.hoisted(() => ({ state: undefined as State | undefined, revision: 0, unavailable: false }));
vi.mock('mongodb', async (importOriginal) => {
  const mongodb = await importOriginal<typeof import('mongodb')>();
  return {
    ...mongodb,
    MongoClient: class {
      async connect() {}
      async close() {}
      db() {
        return { collection: () => ({
          findOne: async () => db.state ? { revision: db.revision, state: structuredClone(db.state) } : null,
          updateOne: async (filter: { revision?: number }, update: { $setOnInsert?: { state: State }; $set?: { state: State }; $inc?: { revision: number } }) => {
            if (update.$setOnInsert && !db.state) db.state = structuredClone(update.$setOnInsert.state);
            if (update.$set && db.revision === filter.revision && !db.unavailable) {
              db.state = structuredClone(update.$set.state);
              db.revision += update.$inc?.revision ?? 0;
              return { matchedCount: 1 };
            }
            return { matchedCount: 0 };
          },
        }) };
      }
    },
  };
});

import { assertStorageCapacity, MongoStore } from '../src/store.js';

beforeEach(() => { db.state = undefined; db.revision = 0; db.unavailable = false; });

test('Mongo store preserves concurrent state updates and reconnecting does not reset the journal', async () => {
  const first = new MongoStore('mongodb://fixture', 'test');
  const second = new MongoStore('mongodb://fixture', 'test');
  await Promise.all([first.connect(), second.connect()]);
  await Promise.all([first, second].map((store, i) => store.update(state => ({
    ...state, sessions: [...state.sessions, { digest: 'digest-' + i, address: 'wallet', expiresAt: 10 }],
  }))));
  await Promise.all([first.close(), second.close()]);
  const restarted = new MongoStore('mongodb://fixture', 'test');
  await restarted.connect();
  expect((await restarted.read()).sessions.map(session => session.digest).sort()).toEqual(['digest-0', 'digest-1']);
  expect((await restarted.update(state => state)).sessions).toHaveLength(2);
  await restarted.close();
});

test('Mongo store reports contention and protects space for pending chain journals', async () => {
  const store = new MongoStore('mongodb://fixture', 'test');
  await expect(store.read()).rejects.toThrow(/durable state is missing/i);
  await store.connect();
  const state = await store.read();
  expect(() => assertStorageCapacity({ ...state, challenges: [{ id: 'huge', address: 'wallet', message: 'a'.repeat(13 * 1024 * 1024), expiresAt: 10 }] }))
    .toThrow(/retained history capacity/i);
  db.unavailable = true;
  await expect(store.update(current => ({ ...current, workerLease: { token: 'candidate', expiresAt: 15 } }))).rejects.toMatchObject({ code: 'STORE_CONTENTION' });
  expect((await store.read()).workerLease).toBeUndefined();
  await store.close();
});
