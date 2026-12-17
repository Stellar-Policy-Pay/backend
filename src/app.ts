import { AppError, parse, pending, vaultAddress } from './domain.js';
import { OwnerAuth, SESSION_MS, clientAddress, rateLimit, sessionCookieName } from './auth.js';
import { OwnerOperations } from './owner.js';
import { Payments } from './payments.js';
import type { OwnerChain, Settlement } from './stellar-port.js';
import type { AtomicStore } from './store.js';
import type { Passkeys } from './passkeys.js';
import type { TelegramBot } from './telegram.js';
import type { BridgeTransfers } from './bridge-service.js';
import { CctpError } from './bridge/types.js';
import { CCTP_TESTNET_ROUTES, STELLAR_CCTP_DOMAIN } from './bridge/registry.js';

const MAX_BODY = 144_000;

async function readJson(request: Request): Promise<unknown> {
  if (Number(request.headers.get('content-length')) > MAX_BODY)
    throw new AppError('BODY_TOO_LARGE', 'The request body is too large.', 413);
  if (!request.headers.get('content-type')?.toLowerCase().startsWith('application/json') || !request.body)
    throw new AppError('JSON_REQUIRED', 'Send an application/json body.', 415);
  const reader = request.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let text = '';
  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      size += next.value.byteLength;
      if (size > MAX_BODY) {
        void reader.cancel().catch(() => {});
        throw new AppError('BODY_TOO_LARGE', 'The request body is too large.', 413);
      }
      text += decoder.decode(next.value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw new AppError('INVALID_JSON', 'The request body must be valid UTF-8 JSON.');
  } finally {
    reader.releaseLock();
  }
}

function cookieToken(request: Request) {
  const cookies = request.headers.get('cookie')?.split(';') ?? [];
  return cookies.map(pair => pair.trim()).find(pair => pair.startsWith(sessionCookieName + '='))?.slice(sessionCookieName.length + 1);
}

function sessionCookie(token: string, secure: boolean, maxAge = SESSION_MS / 1000) {
  return `${sessionCookieName}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function bearer(request: Request) {
  const key = /^Bearer (spp_[A-Za-z0-9_-]{43}|spp_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(
    request.headers.get('authorization') ?? '')?.[1];
  if (!key) throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  return key;
}

function applyIdempotencyHeader(input: unknown, request: Request): unknown {
  const key = request.headers.get('idempotency-key')?.trim();
  if (!key || !input || typeof input !== 'object' || Array.isArray(input)) return input;
  if ('idempotencyKey' in input || 'idempotency_key' in input) return input;
  return { ...input, idempotencyKey: key };
}

interface AppOptions {
  store: AtomicStore;
  stellar: OwnerChain & Settlement;
  appOrigin: string;
  frontendProxyToken?: string;
  now?: () => number;
  report?: (reference: string, code: string) => void;
  owners?: OwnerOperations;
  wakeWorker?: () => Promise<void>;
  wakeTelegram?: () => Promise<void>;
  passkeys?: Passkeys;
  telegram?: TelegramBot;
  bridge?: BridgeTransfers;
  merchant?: (request: Request) => Promise<Response>;
  keySecret?: string;
}

export function createApp({ store, stellar, appOrigin, frontendProxyToken, now = Date.now, report = () => {},
  owners = new OwnerOperations(store, stellar, now, report), wakeWorker, wakeTelegram, passkeys, telegram, bridge, merchant,
  keySecret }: AppOptions) {
  const auth = new OwnerAuth(store, appOrigin, now);
  const payments = new Payments(store, stellar, now, { ...(bridge ? { bridge } : {}), ...(keySecret ? { keySecret } : {}) });
  const secure = new URL(appOrigin).protocol === 'https:';

  return async function app(request: Request, remoteAddress: string = 'unknown'): Promise<Response> {
    const method = request.method;
    const { pathname, searchParams } = new URL(request.url);
    const origin = request.headers.get('origin');
    const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin' });
    if (origin === appOrigin) {
      headers.set('access-control-allow-origin', origin);
      headers.set('access-control-allow-credentials', 'true');
    }
    const requestId = request.headers.get('x-request-id')?.slice(0, 80) || crypto.randomUUID();
    headers.set('x-request-id', requestId);
    const ok = (data: unknown, status = 200, extra?: Record<string, string>) => {
      for (const [name, value] of Object.entries(extra ?? {})) headers.set(name, value);
      return Response.json({ success: true, data }, { status, headers });
    };

    try {
      if (method === 'OPTIONS' && origin === appOrigin) {
        headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
        headers.set('access-control-allow-headers', 'Content-Type, Authorization, Idempotency-Key, X-SPP-Expected-Owner, X-Request-Id');
        headers.set('access-control-max-age', '600');
        return new Response(null, { status: 204, headers });
      }
      if (method === 'GET' && pathname === '/healthz') return ok({ status: 'ready' });
      const authRoute = pathname.startsWith('/api/auth/');
      const ip = clientAddress(request.headers, remoteAddress, frontendProxyToken);
      await rateLimit(store, authRoute ? 'auth-ip' : 'api-ip', ip, authRoute ? 600 : 1800, now());
      if (method === 'GET' && pathname === '/api/config') return ok({
        ...stellar.config, fullOrbit: { passkeys: passkeys?.config, telegramBot: telegram?.botName, v3: Boolean(stellar.supportsV3),
          ...(bridge ? { bridge: true } : {}), ...(stellar.prepareX402 ? { x402: true } : {}) } });
      if (method === 'GET' && pathname === '/api/chains') return ok({ chains: CCTP_TESTNET_ROUTES.map(route => ({
        domain: route.domain, chain: route.slug, label: route.label, family: route.family,
        explorer: route.explorer, ...(route.family === 'evm' ? { chainId: route.chainId } : {}),
        spendEnabled: route.domain !== STELLAR_CCTP_DOMAIN && !!bridge?.spendReady(route.domain) })) });
      if (method === 'GET' && pathname === '/api/explorer/requests') {
        await rateLimit(store, 'explorer-ip', ip, 300, now());
        const limitText = searchParams.get('limit');
        if (limitText !== null && !/^(?:[1-9][0-9]?|100)$/.test(limitText))
          throw new AppError('INVALID_INPUT', 'The explorer limit must be between 1 and 100.');
        return ok(await payments.explorerList(limitText === null ? undefined : Number(limitText), searchParams.get('q') ?? undefined));
      }
      const explorerId = /^\/api\/explorer\/requests\/([^/]+)$/.exec(pathname)?.[1];
      if (method === 'GET' && explorerId) {
        await rateLimit(store, 'explorer-ip', ip, 300, now());
        return ok(await payments.explorerGet(explorerId));
      }
      if (method === 'GET' && merchant && pathname === '/api/demo/x402/data') return merchant(request);
      if (method === 'POST' && telegram && pathname === '/api/telegram/webhook') {
        const { pending } = await telegram.webhook(request.headers.get('x-telegram-bot-api-secret-token'), await readJson(request));
        if (pending) await wakeTelegram?.();
        return ok({});
      }
      if (pathname.startsWith('/api/v1/')) {
        const key = bearer(request);
        const vaultId = await payments.agentScope(key);
        const writeSubmission = method === 'POST' && (pathname === '/api/v1/spend' || pathname === '/api/v1/payments');
        if (writeSubmission) await rateLimit(store, 'agent-key-write', await payments.keyScope(key), 60, now());
        await rateLimit(store, 'agent-vault', vaultId, 180, now());
        if (method === 'GET' && pathname === '/api/v1/profile') return ok(await payments.profile(key));
        if (method === 'GET' && pathname === '/api/v1/stats') return ok(await payments.stats(key));
        if (method === 'GET' && pathname === '/api/v1/policy') return ok(await payments.safePolicy(key));
        if (method === 'GET' && pathname === '/api/v1/balance') return ok(await payments.balance(key));
        if (method === 'GET' && pathname === '/api/v1/chains') return ok({ chains: payments.supportedChains() });
        if (method === 'POST' && pathname === '/api/v1/payments/preflight') return ok(await payments.preflight(key, await readJson(request)));
        if (pathname === '/api/v1/x402/authorizations' && method === 'POST' && stellar.prepareX402) {
          const payment = await payments.createX402(key, await readJson(request));
          if (pending(payment.status)) await wakeWorker?.();
          return ok(payment, 202, { 'retry-after': '10' });
        }
        const checkout = stellar.prepareX402 && /^\/api\/v1\/x402\/authorizations\/([^/]+)(\/receipt)?$/.exec(pathname);
        if (checkout?.[1]) {
          if (method === 'GET' && !checkout[2]) return ok(await payments.getX402(key, checkout[1]));
          if (method === 'POST' && checkout[2]) return ok(await payments.confirmX402(key, checkout[1], await readJson(request)));
        }
        if (pathname === '/api/v1/spend' || pathname === '/api/v1/payments') {
          if (method === 'POST') {
            const input = applyIdempotencyHeader(await readJson(request), request);
            const payment = await payments.create(key, input);
            if (pending(payment.status)) await wakeWorker?.();
            return pending(payment.status) ? ok(payment, 202, { 'retry-after': '10' })
              : ok(payment, 200);
          }
          if (method === 'GET') {
            const limit = searchParams.get('limit');
            if (limit !== null && !/^(?:[1-9][0-9]?|100)$/.test(limit))
              throw new AppError('INVALID_INPUT', 'The payment history limit must be between 1 and 100.');
            return ok(await payments.list(key, limit === null ? undefined : Number(limit)));
          }
        }
        if (method === 'GET' && pathname === '/api/v1/requests') {
          const limit = searchParams.get('limit');
          if (limit !== null && !/^(?:[1-9][0-9]?|100)$/.test(limit))
            throw new AppError('INVALID_INPUT', 'The request history limit must be between 1 and 100.');
          return ok(await payments.list(key, limit === null ? undefined : Number(limit)));
        }
        if (method === 'POST' && pathname === '/api/v1/requests/recover') {
          const body = await readJson(request) as { idempotencyKey?: unknown; idempotency_key?: unknown };
          const value = body.idempotencyKey ?? body.idempotency_key;
          if (typeof value !== 'string') throw new AppError('INVALID_INPUT', 'idempotencyKey: A string idempotency key is required.');
          return ok(await payments.recover(key, value));
        }
        const id = /^\/api\/v1\/(?:payments|requests)\/([^/]+)$/.exec(pathname)?.[1];
        if (method === 'GET' && id) return ok(await payments.get(key, id));
      }

      if ((pathname.startsWith('/api/auth/') || pathname.startsWith('/api/owner/')) && method === 'POST' && origin !== appOrigin)
        throw new AppError('INVALID_ORIGIN', 'This action must come from the configured app origin.', 403);

      const token = cookieToken(request);
      if (authRoute) {
        if (passkeys && method === 'POST' && pathname.startsWith('/api/auth/passkey/')) {
          await rateLimit(store, 'passkey-ip', ip, 12, now());
          if (pathname === '/api/auth/passkey/options') return ok(await passkeys.options(await readJson(request)));
          if (pathname === '/api/auth/passkey/verify') {
            const result = await passkeys.verify(await readJson(request));
            if (result.status === 'ready') {
              const { token: passkeyToken, ...identity } = result;
              headers.set('set-cookie', sessionCookie(passkeyToken, secure));
              return ok(identity);
            }
            await wakeWorker?.();
            return ok(result);
          }
        }
        if (method === 'POST' && pathname === '/api/auth/challenge') return ok(await auth.challenge(await readJson(request)));
        if (method === 'POST' && pathname === '/api/auth/verify') {
          const session = await auth.verify(await readJson(request));
          headers.set('set-cookie', sessionCookie(session.token, secure));
          return ok({ address: session.address });
        }
        if (method === 'GET' && pathname === '/api/auth/session') {
          const address = await auth.address(token);
          return ok(passkeys ? await passkeys.identity(address) : { address });
        }
        if (method === 'POST' && pathname === '/api/auth/logout') {
          await auth.logout(token);
          headers.set('set-cookie', sessionCookie('', secure, 0));
          return ok({});
        }
      }

      if (pathname.startsWith('/api/owner/')) {
        const owner = await auth.address(token);
        const expectedOwner = request.headers.get('x-spp-expected-owner');
        if (method === 'POST' && expectedOwner !== null && expectedOwner !== owner)
          throw new AppError('OWNER_SESSION_CHANGED', 'This tab is signed in as a different owner. Sign in again before retrying.', 401);
        await rateLimit(store, method === 'GET' ? 'owner-read' : 'owner-write', owner, method === 'GET' ? 120 : 60, now());
        if (telegram && method === 'POST' && pathname === '/api/owner/telegram/pair') return ok(await telegram.pair(owner, await readJson(request)));
        if (telegram && method === 'POST' && pathname === '/api/owner/telegram/unlink') return ok(await telegram.unlink(owner));
        if (bridge && method === 'GET' && pathname === '/api/owner/bridge/routes') return ok(bridge.routes());
        if (method === 'GET' && pathname === '/api/owner/balance') return ok(await payments.ownerBalance(owner));
        const transfers = bridge && /^\/api\/owner\/agents\/([^/]+)\/bridge-transfers(?:\/([^/]+)(\/submit)?)?$/.exec(pathname);
        if (bridge && transfers) {
          const vault = parse(vaultAddress, transfers[1]);
          const [, , transferId, submit] = transfers;
          if (!transferId && method === 'GET') return ok(await bridge.list(owner, vault));
          if (!transferId && method === 'POST') return ok(await bridge.create(owner, vault, await readJson(request)), 201);
          if (transferId && !submit && method === 'GET') return ok(await bridge.get(owner, vault, transferId));
          if (transferId && submit && method === 'POST') {
            const transfer = await bridge.submit(owner, vault, transferId, await readJson(request));
            if (transfer.status === 'awaiting_attestation' || transfer.status === 'minting') await wakeWorker?.();
            return ok(transfer, 202);
          }
        }
        if (method === 'GET' && pathname === '/api/owner/agents') return ok(await owners.list(owner));
        if (method === 'POST' && pathname === '/api/owner/setup') return ok(await owners.setup(owner, await readJson(request)), 201);
        if (method === 'POST' && pathname === '/api/owner/confirm') {
          const { bridgeTransferId, ...operation } = await owners.confirm(owner, await readJson(request));
          if (wakeWorker && (operation.status === 'pending' || (bridgeTransferId && await bridge?.needsWithdrawalWork(operation.vaultId, bridgeTransferId))))
            await wakeWorker();
          return ok(operation);
        }
        const match = /^\/api\/owner\/agents\/([^/]+)(?:\/(actions|credentials))?$/.exec(pathname);
        if (match) {
          const id = parse(vaultAddress, match[1]);
          if (method === 'GET' && !match[2]) return ok(await owners.detail(owner, id));
          if (method === 'POST' && match[2] === 'actions') return ok(await owners.action(owner, id, await readJson(request)), 201);
          if (method === 'POST' && match[2] === 'credentials') return ok({ apiKey: await payments.issueKey(owner, id) });
        }
      }
      throw new AppError('NOT_FOUND', 'This API route was not found.', 404);
    } catch (error) {
      if (!(error instanceof AppError || error instanceof CctpError)) report('http', 'UPSTREAM_UNAVAILABLE');
      const failure = error instanceof AppError || error instanceof CctpError ? error :
        new AppError('UPSTREAM_UNAVAILABLE', 'The service is temporarily unavailable.', 503);
      if (failure.status === 429) headers.set('retry-after', String(failure instanceof AppError ? failure.retryAfterSeconds ?? 60 : 60));
      if (failure.status === 401 && pathname.startsWith('/api/v1/')) headers.set('www-authenticate', 'Bearer');
      return Response.json({ success: false, error: { code: failure.code, message: failure.message,
        ...(failure instanceof AppError && failure.retryAfterSeconds ? { retryAfterSeconds: failure.retryAfterSeconds } : {}),
        requestId } }, { status: failure.status, headers });
    }
  };
}
