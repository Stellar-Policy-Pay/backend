import { expect, test } from 'vitest';
import { TelegramBot } from '../src/telegram.js';
import { MemoryStore } from '../src/store.js';

const update = (id: number, text: string) => ({ update_id: id, message: { text, chat: { id: 44, type: 'private' }, from: { id: 44 } } });

test('a Telegram link binds one authenticated owner to the private chat once', async () => {
  const store = new MemoryStore();
  const sent: { chatId: string; text: string; link?: string }[] = [];
  const telegram = new TelegramBot(store, {
    appOrigin: 'https://vault.example', botName: 'PolicyPayExampleBot', webhookSecret: 'local-webhook-secret',
    async send(chatId, text, link) { sent.push({ chatId, text, link }); },
    async vaultSummary(owner) { return 'Vault for ' + owner; },
  });
  const deliver = async (id: number, text: string) => {
    await telegram.webhook('local-webhook-secret', update(id, text));
    await telegram.runPending();
  };
  await expect(telegram.webhook('wrong', update(1, '/start'))).rejects.toMatchObject({ status: 401 });
  await deliver(1, '/start');
  const code = new URL(sent[0]!.link!).searchParams.get('telegram');
  await telegram.pair('owner-1', { code });
  await expect(telegram.pair('another-owner', { code })).rejects.toMatchObject({ code: 'TELEGRAM_PAIR_EXPIRED' });
  await deliver(2, '/vault');
  expect(sent.at(-1)).toMatchObject({ chatId: '44', text: 'Vault for owner-1' });
  await telegram.unlink('owner-1');
  await deliver(3, '/vault');
  expect(sent.at(-1)?.text).toContain('/start');
});

test('pairing produces fresh links after consumption, expiration, or webhook secret rotation', async () => {
  const store = new MemoryStore();
  const sent: string[] = [];
  let now = 10_000;
  const options = {
    appOrigin: 'https://vault.example', botName: 'PolicyPayExampleBot',
    async send(_chatId: string, _text: string, link: string) { sent.push(link); },
    async vaultSummary() { return 'Vault balance'; },
  };
  const webhookCredential = ['local', 'webhook', 'credential'].join('-');
  const telegram = new TelegramBot(store, { ...options, webhookSecret: webhookCredential }, () => now);
  const start = async (id: number, bot = telegram, proof = webhookCredential) => {
    await bot.webhook(proof, update(id, '/start'));
    await bot.runPending();
    return new URL(sent.at(-1)!).searchParams.get('telegram');
  };
  const first = await start(1);
  await expect(telegram.pair('owner-1', { code: first })).resolves.toEqual({ linked: true });
  const second = await start(2);
  expect(second).not.toBe(first);
  await telegram.unlink('owner-1');
  now += 5 * 60_000;
  const third = await start(3);
  expect(third).not.toBe(second);
  const rotatedCredential = ['rotated', 'webhook', 'credential'].join('-');
  const restarted = new TelegramBot(store, { ...options, webhookSecret: rotatedCredential }, () => now);
  const fourth = await start(4, restarted, rotatedCredential);
  expect(fourth).not.toBe(third);
  await expect(restarted.pair('owner-1', { code: fourth })).resolves.toEqual({ linked: true });
});
