import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import type { OwnerChain, Settlement } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';
import { TelegramBot } from '../src/telegram.js';

const appOrigin = 'https://vault.example';
const webhookSecret = 'local-whitelisted-webhook';
const update = (id: number, command = '/start') => ({
  update_id: id, message: { text: command, chat: { id: 77, type: 'private' }, from: { id: 77 } },
});
const botOptions = { appOrigin, botName: 'PolicyPayExampleBot', webhookSecret,
  async vaultSummary() { return 'Vault is funded'; }, async activity() { return 'Recent payment'; } };

test('the public webhook saves an update before the GitHub wake and redelivery reuses the pending update', async () => {
  const store = new MemoryStore();
  const receiver = new TelegramBot(store, botOptions);
  const send = vi.fn(async () => {});
  const worker = new TelegramBot(store, { ...botOptions, send });
  const wakeTelegram = vi.fn(async () => {
    expect((await store.read()).telegramUpdates).toMatchObject([{ id: 41, command: 'start', chatId: '77' }]);
  }).mockRejectedValueOnce(new Error('GitHub dispatch is temporarily unavailable'));
  const app = createApp({ appOrigin, stellar: {} as OwnerChain & Settlement, store, telegram: receiver, wakeTelegram });
  const request = (body: unknown, proof = webhookSecret) => app(new Request(appOrigin + '/api/telegram/webhook', {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': proof },
    body: JSON.stringify(body),
  }));
  expect((await request(update(40), 'wrong')).status).toBe(401);
  expect((await request(update(40, '/unknown'))).status).toBe(200);
  expect(wakeTelegram).not.toHaveBeenCalled();
  expect((await request(update(41))).status).toBe(503);
  expect((await store.read()).telegramUpdates).toHaveLength(1);
  expect((await request(update(41))).status).toBe(200);
  expect(wakeTelegram).toHaveBeenCalledTimes(2);
  expect(send).not.toHaveBeenCalled();
  await receiver.runPending();
  expect(send).not.toHaveBeenCalled();
  await Promise.all([worker.runPending(), worker.runPending()]);
  expect(send).toHaveBeenCalledOnce();
  expect((await store.read()).telegramUpdates?.[0]?.completedAt).toEqual(expect.any(Number));
  expect((await request(update(41))).status).toBe(200);
  expect(wakeTelegram).toHaveBeenCalledTimes(2);
  await worker.runPending();
  expect(send).toHaveBeenCalledOnce();
});

test('a worker interrupted after sending a reply retries the same pairing link without blocking newer updates', async () => {
  let now = 20_000;
  const store = new MemoryStore();
  const send = vi.fn<(chatId: string, text: string, link: string) => Promise<void>>().mockResolvedValue(undefined)
    .mockRejectedValueOnce(new Error('Delivery response was lost.'));
  const bot = new TelegramBot(store, { ...botOptions, send }, () => now);
  await bot.webhook(webhookSecret, update(1));
  await bot.runPending();
  expect((await store.read()).telegramUpdates?.[0]).toMatchObject({ id: 1, retryAt: expect.any(Number) });
  await bot.webhook(webhookSecret, update(2));
  await bot.runPending();
  expect((await store.read()).telegramUpdates?.[1]).toMatchObject({ id: 2, completedAt: now });
  now = (await store.read()).telegramUpdates![0]!.retryAt!;
  await bot.runPending();
  expect(send).toHaveBeenCalledTimes(3);
  const first = send.mock.calls[0]![2];
  expect(send.mock.calls.map(call => call[2])).toEqual([first, first, first]);
  await expect(bot.pair('owner-1', { code: new URL(first).searchParams.get('telegram') })).resolves.toEqual({ linked: true });
});

test('unlinking a chat during its balance read suppresses the previous owner’s reply', async () => {
  const store = new MemoryStore({ telegramLinks: [{ owner: 'owner-1', chatId: '77' }] });
  let reading!: () => void;
  let releaseBalance!: (text: string) => void;
  const started = new Promise<void>(resolve => { reading = resolve; });
  const balance = new Promise<string>(resolve => { releaseBalance = resolve; });
  const send = vi.fn(async () => {});
  const bot = new TelegramBot(store, { ...botOptions, send, async vaultSummary() {
    reading();
    return balance;
  } });
  await bot.webhook(webhookSecret, update(5, '/vault'));
  const delivery = bot.runPending();
  await started;
  try { await bot.unlink('owner-1'); }
  finally { releaseBalance('100 USDC'); }
  await delivery;
  expect(send).toHaveBeenCalledExactlyOnceWith('77', expect.stringContaining('/start'), appOrigin + '/workspace');
});
