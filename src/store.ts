import { BSON, MongoClient, MongoServerError } from 'mongodb';
import { AppError, unresolved, type Payment, type StellarJournal, type Vault } from './domain.js';
import type { OwnerIntent, OwnerPreparation } from './stellar-port.js';
import type { BridgeTransfer } from './bridge-service.js';

// Compare-and-swap pattern adapted from AgentPay, MIT, Copyright 2026 AgentPay contributors.
export const DAY = 86_400_000;
export const HISTORY_AGE = 90 * DAY;
const STATE_LIMIT = 12 * 1024 * 1024;

export interface OwnerOperation {
  id: string;
  owner: string;
  intent: OwnerIntent;
  preparation: OwnerPreparation;
  createdAt: number;
  journal?: StellarJournal;
  signedDigest?: string;
  transactionHash?: string;
  pollAt?: number;
  status: 'prepared' | 'pending' | 'confirmed' | 'failed' | 'verification_failed';
}

export interface PasskeyChallenge {
  id: string;
  mode: 'register' | 'login';
  challenge: string;
  expiresAt: number;
}

export interface PasskeyRecord {
  id: string;
  address: string;
  publicKey: string;
  p256: string;
  counter: number;
  deployment?: StellarJournal;
  ready?: boolean;
  verificationFailed?: boolean;
  retryAt?: number;
}

export type TelegramCommand = 'start' | 'help' | 'vault' | 'policy' | 'history' | 'stats' | 'activity' | 'request' | 'status' | 'balance' | 'requests';

export interface TelegramUpdate {
  id: number;
  chatId: string;
  command: TelegramCommand;
  args?: string;
  completedAt?: number;
  retryAt?: number;
  attempts?: number;
}

export interface TelegramWatch {
  chatId: string;
  owner: string;
  paymentId: string;
  lastStatus: string;
  createdAt: number;
  retryAt?: number;
  failures?: number;
  completedAt?: number;
}

export interface State {
  vaults: Vault[];
  payments: Payment[];
  operations: OwnerOperation[];
  challenges: { id: string; address: string; message: string; expiresAt: number }[];
  sessions: { digest: string; address: string; expiresAt: number }[];
  rateWindows: { key: string; endsAt: number; count: number }[];
  workerLease?: { token: string; expiresAt: number };
  sponsorRevision?: number;
  passkeyChallenges?: PasskeyChallenge[];
  passkeys?: PasskeyRecord[];
  telegramPairs?: { digest: string; chatId: string; expiresAt: number; nonce?: string }[];
  telegramLinks?: { owner: string; chatId: string }[];
  telegramUpdates?: TelegramUpdate[];
  telegramLease?: { token: string; expiresAt: number; updateId: number };
  telegramWatches?: TelegramWatch[];
  telegramWatchLease?: { token: string; expiresAt: number; paymentId: string };
  bridgeTransfers?: BridgeTransfer[];
  bridgeLease?: { token: string; expiresAt: number };
}

export interface AtomicStore {
  read(): Promise<State>;
  update(transform: (state: State) => State): Promise<State>;
}

const emptyState = (): State => ({ vaults: [], payments: [], operations: [], challenges: [], sessions: [], rateWindows: [] });

export function prune(state: State, now: number): State {
  return {
    ...state,
    challenges: state.challenges.filter(item => item.expiresAt > now),
    sessions: state.sessions.filter(item => item.expiresAt > now),
    rateWindows: state.rateWindows.filter(item => item.endsAt > now),
    ...(state.passkeyChallenges ? { passkeyChallenges: state.passkeyChallenges.filter(item => item.expiresAt > now) } : {}),
    ...(state.telegramPairs ? { telegramPairs: state.telegramPairs.filter(item => item.expiresAt > now) } : {}),
    ...(state.telegramUpdates ? { telegramUpdates: state.telegramUpdates.filter(item =>
      item.completedAt === undefined || item.completedAt + DAY > now) } : {}),
    ...(state.telegramWatches ? { telegramWatches: state.telegramWatches.filter(item =>
      item.completedAt === undefined || item.completedAt + 7 * DAY > now) } : {}),
    ...(state.bridgeTransfers ? { bridgeTransfers: state.bridgeTransfers.filter(item =>
      item.status === 'awaiting_attestation' || item.status === 'minting' || item.createdAt + HISTORY_AGE > now) } : {}),
    payments: state.payments.filter(item => unresolved(item) || item.createdAt + HISTORY_AGE > now),
    operations: state.operations.filter(item => item.status === 'pending' || (item.status === 'prepared'
      ? item.preparation.maxTime * 1000 + DAY > now : item.createdAt + HISTORY_AGE > now)),
  };
}

export function sponsorBusy(state: State): boolean {
  return state.operations.some(operation => operation.status === 'pending' && !!operation.preparation.authEntry) ||
    !!state.passkeys?.some(passkey => passkey.deployment && !passkey.ready);
}

export function assertStorageCapacity(state: State) {
  if (BSON.calculateObjectSize(state, { ignoreUndefined: true }) > STATE_LIMIT)
    throw new AppError('STORAGE_CAPACITY', 'The service has reached its retained history capacity. Retry later.', 503);
}

export class MemoryStore implements AtomicStore {
  private state: State;
  constructor(seed: Partial<State> = {}) {
    this.state = structuredClone({ ...emptyState(), ...seed });
  }
  async read() { return structuredClone(this.state); }
  async update(transform: (state: State) => State) {
    this.state = structuredClone(transform(structuredClone(this.state)));
    return structuredClone(this.state);
  }
}

interface RuntimeDocument { _id: string; revision: number; state: State }

export class MongoStore implements AtomicStore {
  readonly #client: MongoClient;
  readonly #database: string;
  readonly #collection: string;
  readonly #id = 'stellar-policy-pay:testnet:v1';
  constructor(uri: string, database: string, collection = 'runtime') {
    this.#database = database;
    this.#collection = collection;
    this.#client = new MongoClient(uri, {
      maxPoolSize: 12, serverSelectionTimeoutMS: 8000, socketTimeoutMS: 12_000,
      readConcern: { level: 'majority' }, writeConcern: { w: 'majority' },
      ignoreUndefined: true,
    });
  }

  private collection() { return this.#client.db(this.#database).collection<RuntimeDocument>(this.#collection); }

  async connect() {
    await this.#client.connect();
    try {
      await this.collection().updateOne({ _id: this.#id }, { $setOnInsert: { revision: 0, state: emptyState() } }, { upsert: true });
    } catch (error) {
      if (!(error instanceof MongoServerError && error.code === 11000)) throw error;
    }
  }

  private async document() {
    const document = await this.collection().findOne({ _id: this.#id });
    if (!document) throw new Error('Durable state is missing.');
    return document;
  }

  async read() { return (await this.document()).state; }

  async update(transform: (state: State) => State) {
    for (let attempt = 0; attempt < 12; attempt++) {
      const { revision, state } = await this.document();
      const next = transform(state);
      if (next === state) return state;
      const result = await this.collection().updateOne({ _id: this.#id, revision }, { $set: { state: next }, $inc: { revision: 1 } });
      if (result.matchedCount === 1) return next;
    }
    throw new AppError('STORE_CONTENTION', 'The service is busy. Retry the request.', 503);
  }

  async close() { await this.#client.close(); }
}
