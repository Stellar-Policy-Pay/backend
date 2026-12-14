import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { opaqueId } from './auth.js';
import { AppError, hashText, parse, secret } from './domain.js';
import { assertStorageCapacity, type AtomicStore, type State, type TelegramUpdate } from './store.js';

const pairAge = 5 * 60_000;
const deliveryLeaseMs = 120_000;
const retryMs = 15_000;
const unlinkedMessage = 'Send /start to link this chat to your vault.';
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const messageSchema = z.object({
  update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  message: z.object({ text: z.string().max(4096), chat: z.object({ id, type: z.literal('private') }),
    from: z.object({ id }) }),
});
const commandSchema = z.enum(['start', 'vault', 'activity']);

interface TelegramOptions {
  botName: string;
  webhookSecret: string;
  appOrigin: string;
  send?(chatId: string, text: string, link: string): Promise<void>;
  vaultSummary(owner: string): Promise<string>;
  activity?(owner: string): Promise<string>;
  report?(reference: string, code: string): void;
}

export class TelegramBot {
  constructor(private readonly store: AtomicStore, private readonly options: TelegramOptions, private readonly now = Date.now) {}

  get botName() { return this.options.botName; }

  async webhook(proof: string | null, input: unknown) {
    const supplied = Buffer.from(proof ?? '');
    const trusted = Buffer.from(this.options.webhookSecret);
    if (supplied.length !== trusted.length || !timingSafeEqual(supplied, trusted))
      throw new AppError('TELEGRAM_UNAUTHORIZED', 'Invalid Telegram webhook secret.', 401);
    const update = messageSchema.safeParse(input);
    if (!update.success || update.data.message.from.id !== update.data.message.chat.id) return { pending: false };
    const { update_id: updateId, message: { chat, text } } = update.data;
    const [, name, addressedBot] = /^\/([a-z]+)(?:@([a-z][a-z0-9_]*))?(?:\s|$)/i.exec(text.trim()) ?? [];
    const command = commandSchema.safeParse(name?.toLowerCase());
    if (!command.success || (addressedBot && addressedBot.toLowerCase() !== this.botName.toLowerCase())) return { pending: false };
    const updates = await this.store.update(state => {
      const existing = state.telegramUpdates ?? [];
      if (existing.some(job => job.id === updateId)) return state;
      const next = { ...state, telegramUpdates: [...existing, { id: updateId, command: command.data, chatId: String(chat.id) }] };
      assertStorageCapacity(next);
      return next;
    });
    return { pending: updates.telegramUpdates!.some(job => job.id === updateId && job.completedAt === undefined) };
  }

  needsWork(state: State) {
    return !!this.options.send && !!state.telegramUpdates?.some(job => job.completedAt === undefined);
  }

  async runPending() {
    const send = this.options.send;
    if (!send) return;
    const token = secret();
    const leased = await this.store.update(state => {
      const now = this.now();
      if (state.telegramLease && state.telegramLease.expiresAt > now) return state;
      const job = state.telegramUpdates?.find(job => job.completedAt === undefined && (job.retryAt ?? 0) <= now);
      return job ? { ...state, telegramLease: { token, expiresAt: now + deliveryLeaseMs, updateId: job.id } } : state;
    });
    if (leased.telegramLease?.token !== token) return;
    const job = leased.telegramUpdates!.find(job => job.id === leased.telegramLease!.updateId)!;
    let completed = false;
    try {
      const { text, link, owner } = await this.reply(job);
      const state = await this.store.read();
      const lease = state.telegramLease;
      if (lease?.token !== token || lease.expiresAt <= this.now()) return;
      const currentOwner = state.telegramLinks?.find(item => item.chatId === job.chatId)?.owner;
      const stillLinked = job.command === 'start' || owner === currentOwner;
      await send(job.chatId, stillLinked ? text : unlinkedMessage, link);
      completed = true;
    } catch (error) {
      completed = error instanceof AppError && error.code === 'TELEGRAM_DELIVERY_REJECTED';
      this.options.report?.('telegram:' + job.id, completed ? 'TELEGRAM_DELIVERY_REJECTED' : 'TELEGRAM_DELIVERY_PENDING');
    } finally {
      await this.finishDelivery(job, token, completed);
    }
  }

  private async finishDelivery(job: TelegramUpdate, token: string, completed: boolean) {
    await this.store.update(state => {
      if (state.telegramLease?.token !== token) return state;
      const attempts = (job.attempts ?? 0) + 1;
      const now = this.now();
      const result = completed ? { completedAt: now, retryAt: undefined, attempts: undefined }
        : { attempts, retryAt: now + Math.min(deliveryLeaseMs, retryMs * attempts) };
      return { ...state, telegramLease: undefined, telegramUpdates: state.telegramUpdates!.map(item =>
        item.id === job.id ? { ...item, ...result } : item) };
    });
  }

  private async reply({ command, chatId }: TelegramUpdate): Promise<{ link: string; text: string; owner?: string }> {
    const link = new URL('/workspace', this.options.appOrigin);
    if (command === 'start') {
      link.searchParams.set('telegram', await this.start(chatId));
      return { link: link.href, text: 'Sign in to Stellar Policy Pay and connect this chat. Pairing links are valid for up to five minutes.' };
    }
    const owner = (await this.store.read()).telegramLinks?.find(item => item.chatId === chatId)?.owner;
    const text = !owner ? unlinkedMessage :
      command === 'activity' && this.options.activity ? await this.options.activity(owner) : await this.options.vaultSummary(owner);
    return { link: link.href, text, owner };
  }

  private async start(chatId: string) {
    const nonce = secret();
    const now = this.now();
    const saved = await this.store.update(state => {
      const active = (state.telegramPairs ?? []).filter(pair => pair.expiresAt > now);
      const prior = active.find(pair => pair.chatId === chatId);
      if (prior?.nonce && prior.digest === hashText(this.pairCode(prior.nonce))) return state;
      const next = { ...state, telegramPairs: [...active.filter(pair => pair.chatId !== chatId),
        { digest: hashText(this.pairCode(nonce)), nonce, chatId, expiresAt: now + pairAge }] };
      assertStorageCapacity(next);
      return next;
    });
    const pairing = saved.telegramPairs!.find(pair => pair.chatId === chatId && pair.expiresAt > now)!;
    return this.pairCode(pairing.nonce!);
  }

  private pairCode(nonce: string) {
    return createHmac('sha256', this.options.webhookSecret).update('telegram-pair-v1:').update(nonce).digest('base64url');
  }

  async pair(owner: string, body: unknown) {
    const { code } = parse(z.strictObject({ code: opaqueId }), body);
    const digest = hashText(code);
    await this.store.update(state => {
      const active = (state.telegramPairs ?? []).filter(pair => pair.expiresAt > this.now());
      const pairing = active.find(item => item.digest === digest);
      if (!pairing) throw new AppError('TELEGRAM_PAIR_EXPIRED', 'Send /start in Telegram for a fresh pairing link.', 409);
      const links = state.telegramLinks ?? [];
      if (links.some(link => link.chatId === pairing.chatId && link.owner !== owner))
        throw new AppError('TELEGRAM_ALREADY_LINKED', 'Disconnect this chat from its current workspace first.', 409);
      return { ...state, telegramPairs: active.filter(item => item !== pairing),
        telegramLinks: [...links.filter(link => link.owner !== owner), { owner, chatId: pairing.chatId }] };
    });
    return { linked: true };
  }

  async unlink(owner: string) {
    await this.store.update(state => ({ ...state, telegramLinks: (state.telegramLinks ?? []).filter(item => item.owner !== owner) }));
    return { linked: false };
  }
}

export function telegramSender(token: string, fetcher: typeof fetch = fetch) {
  return async (chatId: string, text: string, link?: string) => {
    try {
      const response = await fetcher(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: text.slice(0, 4000),
          ...(link ? { reply_markup: { inline_keyboard: [[{ text: 'Open Stellar Policy Pay', url: link }]] } } : {}) }),
      });
      if (response.status === 400 || response.status === 403)
        throw new AppError('TELEGRAM_DELIVERY_REJECTED', 'Telegram declined delivery to this chat.', 409);
      if (!response.ok || (await response.json() as { ok?: unknown }).ok !== true) throw new Error('Telegram sendMessage did not succeed.');
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw new AppError('TELEGRAM_UNAVAILABLE', 'Telegram could not deliver the reply. Retry shortly.', 503);
    }
  };
}
