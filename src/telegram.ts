import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { opaqueId } from './auth.js';
import { AppError, hashText, parse, secret } from './domain.js';
import { assertStorageCapacity, type AtomicStore, type State, type TelegramUpdate, type TelegramWatch } from './store.js';

const pairAge = 5 * 60_000;
const deliveryLeaseMs = 120_000;
const retryMs = 15_000;
const unlinkedMessage = 'Send /start to link this chat to your vault.';
const paymentNotifyStatuses = new Set(['approved', 'executing', 'bridging', 'awaiting_settlement', 'settled', 'rejected', 'needs_information', 'failed', 'verification_failed', 'expired']);
const paymentTerminalStatuses = new Set(['settled', 'rejected', 'needs_information', 'failed', 'verification_failed', 'expired']);
const commandHelp = [
  'Stellar Policy Pay commands',
  '/start — link this chat or show your vault',
  '/request <service> <amount> <recipient> [chain] [purpose] — request an agent payment',
  '  Example: /request Spotify 10 GC… Monthly subscription',
  '  Cross-chain: /request Spotify 10 0x… base-sepolia Monthly subscription',
  '/status <request-id> — check a payment request, verdict, and payout',
  '/requests — list your latest payment requests',
  '/balance — vault balance and spending readiness',
  '/vault — vault balances',
  '/policy — active spending policy',
  '/history — recent agent and bridge activity',
  '/stats — request and settlement statistics',
  '/activity — recent activity (alias of /history)',
  '/help — show this command list',
].join('\n');
const botCommands = [
  { command: 'start', description: 'Link this chat or show your vault' },
  { command: 'request', description: 'Request an agent payment' },
  { command: 'status', description: 'Check a payment request and payout' },
  { command: 'requests', description: 'List your latest requests' },
  { command: 'balance', description: 'Show vault balance and readiness' },
  { command: 'vault', description: 'Show vault balances' },
  { command: 'policy', description: 'Show the active spending policy' },
  { command: 'history', description: 'Show recent request history' },
  { command: 'stats', description: 'Show request and settlement statistics' },
  { command: 'activity', description: 'Show recent activity' },
  { command: 'help', description: 'Show all commands' },
] as const;
const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const messageSchema = z.object({
  update_id: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  message: z.object({ text: z.string().max(4096), chat: z.object({ id, type: z.literal('private') }),
    from: z.object({ id }) }),
});
const commandSchema = z.enum(['start', 'help', 'request', 'status', 'requests', 'balance', 'vault', 'policy', 'history', 'stats', 'activity']);

interface TelegramOptions {
  botName: string;
  webhookSecret: string;
  appOrigin: string;
  send?(chatId: string, text: string, link: string): Promise<void>;
  vaultSummary(owner: string): Promise<string>;
  activity?(owner: string): Promise<string>;
  policySummary?(owner: string): Promise<string>;
  statsSummary?(owner: string): Promise<string>;
  balance?(owner: string): Promise<string>;
  requests?(owner: string): Promise<string>;
  request?(owner: string, input: { args: string; updateId: number; chatId: string }): Promise<{ text: string; paymentId: string; status: string }>;
  paymentStatus?(owner: string, paymentId: string): Promise<{ status: string; text: string }>;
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
    const [, name, addressedBot, rawArgs] = /^\/([a-z]+)(?:@([a-z][a-z0-9_]*))?(?:\s+([\s\S]*))?$/i.exec(text.trim()) ?? [];
    const command = commandSchema.safeParse(name?.toLowerCase());
    if (!command.success || (addressedBot && addressedBot.toLowerCase() !== this.botName.toLowerCase())) return { pending: false };
    const args = rawArgs?.trim().slice(0, 2000);
    const updates = await this.store.update(state => {
      const existing = state.telegramUpdates ?? [];
      if (existing.some(job => job.id === updateId)) return state;
      const next = { ...state, telegramUpdates: [...existing, { id: updateId, command: command.data, chatId: String(chat.id), ...(args ? { args } : {}) }] };
      assertStorageCapacity(next);
      return next;
    });
    return { pending: updates.telegramUpdates!.some(job => job.id === updateId && job.completedAt === undefined) };
  }

  needsWork(state: State) {
    return !!this.options.send && (!!state.telegramUpdates?.some(job => job.completedAt === undefined) ||
      (!!this.options.paymentStatus && !!state.telegramWatches?.some(watch => watch.completedAt === undefined)));
  }

  async runPending() {
    if (!this.options.send) return;
    const processedUpdate = await this.runUpdate();
    if (!processedUpdate) await this.runWatch();
  }

  private async runUpdate() {
    const send = this.options.send;
    if (!send) return;
    const token = secret();
    const leased = await this.store.update(state => {
      const now = this.now();
      if (state.telegramLease && state.telegramLease.expiresAt > now) return state;
      const job = state.telegramUpdates?.find(job => job.completedAt === undefined && (job.retryAt ?? 0) <= now);
      return job ? { ...state, telegramLease: { token, expiresAt: now + deliveryLeaseMs, updateId: job.id } } : state;
    });
    if (leased.telegramLease?.token !== token) return false;
    const job = leased.telegramUpdates!.find(job => job.id === leased.telegramLease!.updateId)!;
    let completed = false;
    try {
      const { text, link, owner, watch } = await this.reply(job);
      const state = await this.store.read();
      const lease = state.telegramLease;
      if (lease?.token !== token || lease.expiresAt <= this.now()) return true;
      const currentOwner = state.telegramLinks?.find(item => item.chatId === job.chatId)?.owner;
      const stillLinked = job.command === 'start' || owner === currentOwner;
      await send(job.chatId, stillLinked ? text : unlinkedMessage, link);
      if (stillLinked && owner && watch) await this.addWatch(job.chatId, owner, watch);
      completed = true;
    } catch (error) {
      completed = error instanceof AppError && error.code === 'TELEGRAM_DELIVERY_REJECTED';
      this.options.report?.('telegram:' + job.id, completed ? 'TELEGRAM_DELIVERY_REJECTED' : 'TELEGRAM_DELIVERY_PENDING');
    } finally {
      await this.finishDelivery(job, token, completed);
    }
    return true;
  }

  private async addWatch(chatId: string, owner: string, watch: { paymentId: string; status: string }) {
    await this.store.update(state => {
      const watches = state.telegramWatches ?? [];
      if (watches.some(item => item.chatId === chatId && item.paymentId === watch.paymentId))
        return state;
      const next = { ...state, telegramWatches: [...watches, { chatId, owner, paymentId: watch.paymentId,
        lastStatus: watch.status, createdAt: this.now() }] };
      assertStorageCapacity(next);
      return next;
    });
  }

  private async runWatch() {
    const send = this.options.send;
    const paymentStatus = this.options.paymentStatus;
    if (!send || !paymentStatus) return;
    const token = secret();
    const leased = await this.store.update(state => {
      const now = this.now();
      if (state.telegramWatchLease && state.telegramWatchLease.expiresAt > now) return state;
      const watch = state.telegramWatches?.find(item => item.completedAt === undefined && (item.retryAt ?? 0) <= now);
      return watch ? { ...state, telegramWatchLease: { token, expiresAt: now + deliveryLeaseMs, paymentId: watch.paymentId } } : state;
    });
    if (leased.telegramWatchLease?.token !== token) return;
    const watch = leased.telegramWatches?.find(item => item.paymentId === leased.telegramWatchLease!.paymentId && item.completedAt === undefined);
    if (!watch) {
      await this.store.update(state => state.telegramWatchLease?.token === token ? { ...state, telegramWatchLease: undefined } : state);
      return;
    }
    const patch: Partial<TelegramWatch> = {};
    let complete = false;
    try {
      const state = await this.store.read();
      const linked = state.telegramLinks?.some(item => item.chatId === watch.chatId && item.owner === watch.owner);
      if (!linked) {
        complete = true;
      } else {
        const current = await paymentStatus(watch.owner, watch.paymentId);
        const terminal = paymentTerminalStatuses.has(current.status);
        const changed = current.status !== watch.lastStatus;
        if (changed && paymentNotifyStatuses.has(current.status)) {
          await send(watch.chatId, current.text, new URL('/scan?request=' + encodeURIComponent(watch.paymentId), this.options.appOrigin).href);
          patch.lastStatus = current.status;
          patch.failures = undefined;
        } else if (changed) {
          patch.lastStatus = current.status;
        }
        if (terminal) complete = true;
      }
    } catch (error) {
      const rejection = error instanceof AppError && error.code === 'TELEGRAM_DELIVERY_REJECTED';
      const missing = error instanceof AppError && error.status === 404;
      complete = rejection || missing;
      this.options.report?.('telegram:watch:' + watch.paymentId, complete ? (rejection ? 'TELEGRAM_DELIVERY_REJECTED' : 'PAYMENT_NOT_FOUND') : 'TELEGRAM_POLL_PENDING');
      if (!complete) {
        patch.failures = (watch.failures ?? 0) + 1;
        patch.retryAt = this.now() + Math.min(deliveryLeaseMs, retryMs * patch.failures);
      }
    }
    await this.store.update(state => {
      if (state.telegramWatchLease?.token !== token) return state;
      const now = this.now();
      return { ...state, telegramWatchLease: undefined, telegramWatches: (state.telegramWatches ?? []).map(item =>
        item.chatId === watch.chatId && item.paymentId === watch.paymentId
          ? { ...item, ...patch, ...(complete ? { completedAt: now, retryAt: undefined, failures: undefined } : { retryAt: patch.retryAt ?? now + 10_000 }) }
          : item) };
    });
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

  private async reply({ command, chatId, args, id: updateId }: TelegramUpdate): Promise<{ link: string; text: string; owner?: string; watch?: { paymentId: string; status: string } }> {
    const link = new URL('/workspace', this.options.appOrigin);
    const owner = (await this.store.read()).telegramLinks?.find(item => item.chatId === chatId)?.owner;
    if (command === 'start' && !owner) {
      link.searchParams.set('telegram', await this.start(chatId));
      return { link: link.href, text: 'Sign in to Stellar Policy Pay and connect this chat. Pairing links are valid for up to five minutes.' };
    }
    if (command === 'help') return { link: link.href, text: commandHelp, owner };
    if (command === 'start' && owner)
      return { link: link.href, text: `This chat is linked to your vault.\n\n${await this.options.vaultSummary(owner)}`, owner };
    if (!owner) return { link: link.href, text: unlinkedMessage };
    if (command === 'request') {
      if (!this.options.request) return { link: link.href, text: 'Payment requests are not enabled for this Telegram bot.', owner };
      if (!args) return { link: link.href, text: 'Usage: /request <service> <amount> <recipient> [chain] [purpose]\nExample: /request Spotify 10 GC… Monthly subscription', owner };
      try {
        const result = await this.options.request(owner, { args, updateId, chatId });
        const scan = new URL('/scan', this.options.appOrigin);
        scan.searchParams.set('request', result.paymentId);
        return { link: scan.href, text: result.text, owner, watch: { paymentId: result.paymentId, status: result.status } };
      } catch (error) {
        return { link: link.href, text: `Payment request failed — ${this.failureText(error)}`, owner };
      }
    }
    if (command === 'status') {
      if (!this.options.paymentStatus) return { link: link.href, text: 'Request status is unavailable for this Telegram bot.', owner };
      if (!args) return { link: link.href, text: 'Usage: /status <request-id>', owner };
      try {
        const current = await this.options.paymentStatus(owner, args.trim());
        const scan = new URL('/scan', this.options.appOrigin);
        scan.searchParams.set('request', current.text.match(/request (0x[0-9a-f]{64})/i)?.[1] ?? args.trim());
        return { link: scan.href, text: current.text, owner };
      } catch (error) {
        return { link: link.href, text: `Request lookup failed — ${this.failureText(error)}`, owner };
      }
    }
    if (command === 'balance' && this.options.balance) {
      try { return { link: link.href, text: await this.options.balance(owner), owner }; }
      catch (error) { return { link: link.href, text: `Balance lookup failed — ${this.failureText(error)}`, owner }; }
    }
    if (command === 'requests' && this.options.requests) {
      try { return { link: link.href, text: await this.options.requests(owner), owner }; }
      catch (error) { return { link: link.href, text: `Request history failed — ${this.failureText(error)}`, owner }; }
    }
    const text = !owner ? unlinkedMessage :
      command === 'policy' && this.options.policySummary ? await this.options.policySummary(owner) :
      command === 'stats' && this.options.statsSummary ? await this.options.statsSummary(owner) :
      (command === 'activity' || command === 'history') && this.options.activity ? await this.options.activity(owner) : await this.options.vaultSummary(owner);
    return { link: link.href, text, owner };
  }

  private failureText(error: unknown) {
    if (error instanceof AppError) return `${error.code}: ${error.message}`;
    return error instanceof Error ? error.message : 'Unexpected error.';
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
    let chatId: string | undefined;
    await this.store.update(state => {
      const active = (state.telegramPairs ?? []).filter(pair => pair.expiresAt > this.now());
      const pairing = active.find(item => item.digest === digest);
      if (!pairing) throw new AppError('TELEGRAM_PAIR_EXPIRED', 'Send /start in Telegram for a fresh pairing link.', 409);
      const links = state.telegramLinks ?? [];
      if (links.some(link => link.chatId === pairing.chatId && link.owner !== owner))
        throw new AppError('TELEGRAM_ALREADY_LINKED', 'Disconnect this chat from its current workspace first.', 409);
      chatId = pairing.chatId;
      return { ...state, telegramPairs: active.filter(item => item !== pairing),
        telegramLinks: [...links.filter(link => link.owner !== owner), { owner, chatId: pairing.chatId }] };
    });
    if (chatId && this.options.send) {
      try {
        await this.options.send(chatId, `Telegram is linked to Stellar Policy Pay.\n\n${await this.options.vaultSummary(owner)}`,
          new URL('/workspace', this.options.appOrigin).href);
      } catch (error) {
        this.options.report?.('telegram:pair', error instanceof AppError ? error.code : 'TELEGRAM_DELIVERY_PENDING');
      }
    }
    return { linked: true };
  }

  async unlink(owner: string) {
    await this.store.update(state => ({ ...state, telegramLinks: (state.telegramLinks ?? []).filter(item => item.owner !== owner) }));
    return { linked: false };
  }
}

let commandRegistration: { token: string; promise: Promise<void> } | undefined;

export function registerTelegramCommands(token: string, fetcher: typeof fetch = fetch): Promise<void> {
  if (commandRegistration?.token === token) return commandRegistration.promise;
  const promise = (async () => {
    const base = `https://api.telegram.org/bot${token}`;
    for (const [method, body] of [
      ['setMyCommands', { commands: botCommands }],
      ['setChatMenuButton', { menu_button: { type: 'commands' } }],
    ] as const) {
      const response = await fetcher(`${base}/${method}`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8_000),
        headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      const result = await response.json().catch(() => undefined) as { ok?: boolean; description?: string } | undefined;
      if (!response.ok || result?.ok !== true)
        throw new AppError('TELEGRAM_COMMANDS_FAILED', `Telegram ${method} failed: ${result?.description ?? 'unexpected response'}`, 503);
    }
  })();
  commandRegistration = { token, promise };
  promise.catch(() => { if (commandRegistration?.token === token) commandRegistration = undefined; });
  return promise;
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
