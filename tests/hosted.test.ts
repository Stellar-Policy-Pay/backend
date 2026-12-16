import { Keypair, StrKey } from '@stellar/stellar-sdk';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { prepareWithdrawal, STANDARD_FINALITY } from '../src/bridge/index.js';
import type { readConfig } from '../src/config.js';
import { hashText, parsePolicy, USDC_CONTRACT } from '../src/domain.js';
import type { createHttpServer } from '../src/server.js';
import type { MemoryStore, State } from '../src/store.js';

const fixtures = vi.hoisted(() => ({
  queue: vi.fn<() => Promise<void>>(),
  retry: undefined as ((error: Error) => { afterSeconds: number }) | undefined,
  config: vi.fn<typeof readConfig>(),
  snapshot: vi.fn(),
  connect: vi.fn<() => Promise<void>>(),
  close: vi.fn<() => Promise<void>>(),
  seed: {} as Partial<State>,
  store: undefined as MemoryStore | undefined,
  server: undefined as ReturnType<typeof createHttpServer> | undefined,
}));
vi.mock('@vercel/queue', () => ({ send: fixtures.queue,
  handleCallback: (callback: () => Promise<void>, options: { retry: typeof fixtures.retry }) => {
    fixtures.retry = options.retry;
    return callback;
  },
}));
vi.mock('../src/config.js', () => ({ readConfig: fixtures.config, ConfigError: class ConfigError extends Error {} }));
vi.mock('../src/stellar.js', () => ({ createStellar: () => ({ executor, config: { executor }, snapshot: fixtures.snapshot }) }));
vi.mock('../src/genlayer.js', () => ({ createGovernance: () => ({}) }));
vi.mock('../src/server.js', async original => {
  const server = await original<typeof import('../src/server.js')>();
  return { createHttpServer: (...args: Parameters<typeof createHttpServer>) => {
    fixtures.server = server.createHttpServer(...args);
    return fixtures.server;
  } };
});
vi.mock('../src/store.js', async original => {
  const storage = await original<typeof import('../src/store.js')>();
  return { ...storage, MongoStore: class extends storage.MemoryStore {
    constructor() { super(fixtures.seed); fixtures.store = this; }
    connect() { return fixtures.connect(); }
    close() { return fixtures.close(); }
  } };
});

const appOrigin = 'https://pay.example';
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const vault = StrKey.encodeContract(Buffer.alloc(32, 5));
const apiKey = 'spp_' + 'A'.repeat(43);
const webhookSecret = 'test-telegram-webhook-secret';
const dispatchCredential = ['test', 'dispatch', 'credential'].join('-');
const botCredential = ['fixture', 'bot', 'credential'].join('-');

beforeEach(() => {
  vi.resetModules();
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  fixtures.config.mockReturnValue({ appOrigin, stellar: {}, genlayer: {}, cctp: { directions: new Set(), relayer: {} },
    mongo: {}, githubWake: { token: dispatchCredential, repository: 'Stellar-Policy-Pay/backend', ref: 'main' },
    telegram: { botName: 'TestPolicyBot', webhookSecret },
  } as ReturnType<typeof readConfig>);
  fixtures.seed = {};
  fixtures.store = undefined;
  fixtures.server = undefined;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function seedVault() {
  const now = Date.now();
  const policy = parsePolicy({ mandate: 'Pay for approved data.', perPayment: '1', weekly: '4', lifetime: '10', recipients: [owner],
    validUntil: new Date(now + 86_400_000).toISOString() }, now);
  fixtures.seed = { vaults: [{ id: vault, owner, name: 'Test vault', policy, policyVersion: 1, keyDigest: hashText(apiKey) }] };
  fixtures.snapshot.mockResolvedValue({ owner, executor, token: USDC_CONTRACT, policy, policyVersion: 1, active: true, paused: false,
    week: 2800, weeklySpent: '0', totalSpent: '0', balance: '90000000' });
}

function payment() {
  return new Request(appOrigin + '/api/v1/payments', { method: 'POST',
    headers: { authorization: 'Bearer ' + apiKey, 'content-type': 'application/json' }, body: JSON.stringify({
      recipient: owner, amount: '0.5', service: 'Data API', purpose: 'Read approved data', idempotencyKey: 'invoice-1',
    }) });
}

test.each([[true, false, 202], [false, true, 202], [false, false, 503]] as const)(
  'a payment stays durable with queue accepted=%s and GitHub accepted=%s', async (queue, github, status) => {
    seedVault();
    fixtures.queue.mockImplementation(async () => {
      expect((await fixtures.store!.read()).payments).toMatchObject([{ status: 'queued' }]);
      if (!queue) throw new Error('Queue is down');
    });
    const dispatch = vi.fn<typeof fetch>().mockImplementation(async () => {
      expect((await fixtures.store!.read()).payments).toMatchObject([{ status: 'queued' }]);
      return new Response(null, { status: github ? 204 : 401 });
    });
    vi.stubGlobal('fetch', dispatch);
    const { hostedRuntime } = await import('../src/hosted.js');
    const { app } = await hostedRuntime();
    expect((await app(payment())).status).toBe(status);
    expect(fixtures.queue).toHaveBeenCalledWith('stellar-payments', {}, { delaySeconds: 4, idempotencyKey: expect.stringMatching(/^wake-\d+$/) });
    expect(dispatch).toHaveBeenCalledOnce();
  },
);

test('the hosted Telegram receiver dispatches GitHub and leaves delivery to the bot worker', async () => {
  const dispatch = vi.fn<typeof fetch>().mockImplementation(async (_url, init) => {
    expect(init?.body).toBe('{"ref":"main"}');
    expect((await fixtures.store!.read()).telegramUpdates).toHaveLength(dispatch.mock.calls.length);
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', dispatch);
  const runtime = await (await import('../src/hosted.js')).hostedRuntime();
  for (const id of [1, 2]) {
    const response = await runtime.app(new Request(appOrigin + '/api/telegram/webhook', { method: 'POST',
      headers: { 'x-telegram-bot-api-secret-token': webhookSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: id, message: { text: '/activity', chat: { id: 9, type: 'private' }, from: { id: 9 } } }),
    }));
    expect(response.status).toBe(200);
  }
  expect(dispatch).toHaveBeenCalledTimes(2);
  expect(fixtures.queue).not.toHaveBeenCalled();
  expect(await runtime.reconcile()).toBe(false);
  expect((await fixtures.store!.read()).telegramUpdates).toMatchObject([{ id: 1 }, { id: 2 }]);
});

test.each([
  ['vault', 'Test vault · 9 USDC'],
  ['activity', 'Withdrawal · 1 USDC · complete\nAgent payment · 0.5 USDC · settled'],
] as const)('the Actions entry point sends /%s through the Telegram API and exits idle', async (command, expectedText) => {
  seedVault();
  const config = fixtures.config(process.env);
  fixtures.config.mockReturnValue({ ...config, telegram: { botName: 'TestPolicyBot', webhookSecret, token: botCredential } });
  const reference = '0x' + 'ad'.repeat(32);
  const now = Date.now();
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 6,
    recipient: '0x1234567890123456789012345678901234567890', amountUnits: '1000000', maxFeeUnits: '0' });
  fixtures.seed = { ...fixtures.seed, telegramLinks: [{ owner, chatId: '9' }], telegramUpdates: [{ id: 8, chatId: '9', command }],
    payments: [{ id: reference, vaultId: vault, recipient: owner, service: 'Reports', purpose: 'Read reports', amountUnits: '5000000',
      policyVersion: 1, mandateHash: reference, requestHash: reference, idempotencyKey: 'purchase-one', inputHash: reference,
      status: 'settled', createdAt: now - 1000, expiresAt: now }],
    bridgeTransfers: [{ id: `0x${'cd'.repeat(32)}`, inputHash: reference, vaultId: vault, direction: 'withdraw', amount: '1', domain: 6,
      status: 'complete', createdAt: now, intent, quote: { sourceDomain: 27, destinationDomain: 6,
        amountUnits: '1000000', netAmountUnits: '1000000', maxFeeUnits: '0', minimumFeeBps: 0, finalityThreshold: STANDARD_FINALITY } }],
  };
  const send = vi.fn<typeof fetch>().mockResolvedValue(Response.json({ ok: true }));
  vi.stubGlobal('fetch', send);
  const closed = new Promise<void>(resolve => { fixtures.close.mockImplementation(async () => { resolve(); }); });
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  await import('../src/reconcile-cli.js');
  await closed;
  expect(log).toHaveBeenCalledWith('{"status":"idle"}');
  expect(send).toHaveBeenCalledOnce();
  const [url, request] = send.mock.calls[0]!;
  expect(url).toBe(`https://api.telegram.org/bot${botCredential}/sendMessage`);
  expect(JSON.parse(String(request?.body))).toMatchObject({ chat_id: '9', text: expectedText,
    reply_markup: { inline_keyboard: [[{ url: appOrigin + '/workspace' }]] } });
  expect((await fixtures.store!.read()).telegramUpdates).toMatchObject([{ id: 8, completedAt: expect.any(Number) }]);
});

test('a failed hosted connection closes its store and lets the next request reconnect', async () => {
  fixtures.connect.mockRejectedValueOnce(new Error('DB unavailable'));
  const { hostedRuntime } = await import('../src/hosted.js');
  await expect(hostedRuntime()).rejects.toThrow('DB unavailable');
  expect(fixtures.close).toHaveBeenCalledOnce();
  await expect(hostedRuntime()).resolves.toHaveProperty('reconcile');
  expect(fixtures.connect).toHaveBeenCalledTimes(2);
});

test('the local Node entry point receives and dispatches a Telegram update and shuts down cleanly', async () => {
  const config = fixtures.config(process.env);
  fixtures.config.mockReturnValue({ ...config, host: '127.0.0.1', port: 0 });
  const dispatch = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const requestLocal = fetch.bind(globalThis);
  vi.stubGlobal('fetch', dispatch);
  const ready = new Promise<void>(resolve => { vi.spyOn(console, 'log').mockImplementationOnce(() => { resolve(); }); });
  const stopped = new Promise<void>(resolve => { fixtures.close.mockImplementation(async () => { resolve(); }); });
  const previous = new Set(process.listeners('SIGTERM'));
  await import('../src/index.js');
  await ready;
  const shutdown = process.listeners('SIGTERM').find(listener => !previous.has(listener));
  try {
    const { port } = fixtures.server!.address() as AddressInfo;
    const response = await requestLocal(`http://127.0.0.1:${port}/api/telegram/webhook`, {
      method: 'POST', headers: { 'x-telegram-bot-api-secret-token': webhookSecret, 'content-type': 'application/json' },
      body: JSON.stringify({ update_id: 23, message: { text: '/start', chat: { id: 9, type: 'private' }, from: { id: 9 } } }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ success: true });
    expect(dispatch).toHaveBeenCalledOnce();
    expect((await fixtures.store!.read()).telegramUpdates).toMatchObject([{ id: 23, command: 'start' }]);
  } finally {
    shutdown!('SIGTERM');
    await stopped;
  }
  expect(fixtures.server!.listening).toBe(false);
});

test('cron wake authenticates the request and the queue worker retries pending work', async () => {
  vi.stubEnv('CRON_SECRET', undefined);
  const cron = (await import('../api/recover.js')).GET;
  const cronRequest = (token?: string) => new Request(appOrigin + '/api/recover', {
    headers: token ? { authorization: 'Bearer ' + token } : undefined,
  });
  expect((await cron(cronRequest())).status).toBe(401);
  vi.stubEnv('CRON_SECRET', 'test-secret');
  expect((await cron(cronRequest('bad-secret1'))).status).toBe(401);
  expect(fixtures.queue).not.toHaveBeenCalled();
  expect((await cron(cronRequest('test-secret'))).status).toBe(204);

  const callback = (await import('../api/reconcile.js')).POST;
  const request = () => new Request(appOrigin + '/api/reconcile', { method: 'POST' });
  await expect(callback(request())).resolves.toBeUndefined();
  const runtime = await (await import('../src/hosted.js')).hostedRuntime();
  vi.spyOn(runtime, 'reconcile').mockResolvedValueOnce(true);
  const result: unknown = await callback(request()).catch(error => error);
  expect(result).toBeInstanceOf(Error);
  expect(fixtures.retry!(result as Error)).toEqual({ afterSeconds: 9 });
  expect(fixtures.retry!(new Error('DB unavailable'))).toEqual({ afterSeconds: 30 });
});
