import { AppError, parse, pending, vaultAddress } from './domain.js';
import { OwnerAuth, SESSION_MS, rateLimit, sessionCookieName } from './auth.js';
import { OwnerOperations } from './owner.js';
import { Payments } from './payments.js';
import type { OwnerChain, Settlement } from './stellar-port.js';
import type { AtomicStore } from './store.js';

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
  const key = /^Bearer (spp_[A-Za-z0-9_-]{43})$/i.exec(request.headers.get('authorization') ?? '')?.[1];
  if (!key) throw new AppError('INVALID_API_KEY', 'A valid agent API key is required.', 401);
  return key;
}

interface AppOptions {
  store: AtomicStore;
  stellar: OwnerChain & Settlement;
  appOrigin: string;
  now?: () => number;
  report?: (reference: string, code: string) => void;
  owners?: OwnerOperations;
  wakeWorker?: () => Promise<void>;
}

export function createApp({ store, stellar, appOrigin, now = Date.now, report = () => {},
  owners = new OwnerOperations(store, stellar, now, report), wakeWorker }: AppOptions) {
  const auth = new OwnerAuth(store, appOrigin, now);
  const payments = new Payments(store, stellar, now);
  const secure = new URL(appOrigin).protocol === 'https:';

  return async function app(request: Request, remoteAddress: string = 'unknown'): Promise<Response> {
    const method = request.method;
    const pathname = new URL(request.url).pathname;
    const origin = request.headers.get('origin');
    const headers = new Headers({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', vary: 'Origin' });
    if (origin === appOrigin) {
      headers.set('access-control-allow-origin', origin);
      headers.set('access-control-allow-credentials', 'true');
    }
    const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status, headers });

    try {
      if (method === 'OPTIONS' && origin === appOrigin) {
        headers.set('access-control-allow-methods', 'GET, POST, OPTIONS');
        headers.set('access-control-allow-headers', 'Content-Type, Authorization');
        headers.set('access-control-max-age', '600');
        return new Response(null, { status: 204, headers });
      }
      if (method === 'GET' && pathname === '/healthz') return ok({ status: 'ready' });
      const authRoute = pathname.startsWith('/api/auth/');
      await rateLimit(store, authRoute ? 'auth-ip' : 'api-ip', remoteAddress, authRoute ? 600 : 1800, now());
      if (method === 'GET' && pathname === '/api/config') return ok(stellar.config);
      if (pathname.startsWith('/api/v1/')) {
        const key = bearer(request);
        await rateLimit(store, 'agent-vault', await payments.agentScope(key), 120, now());
        if (pathname === '/api/v1/payments') {
          if (method === 'POST') {
            const payment = await payments.create(key, await readJson(request));
            if (pending(payment.status)) await wakeWorker?.();
            return ok(payment, 202);
          }
          if (method === 'GET') return ok(await payments.list(key));
        }
        const id = /^\/api\/v1\/payments\/([^/]+)$/.exec(pathname)?.[1];
        if (method === 'GET' && id) return ok(await payments.get(key, id));
      }

      if ((pathname.startsWith('/api/auth/') || pathname.startsWith('/api/owner/')) && method === 'POST' && origin !== appOrigin)
        throw new AppError('INVALID_ORIGIN', 'This action must come from the configured app origin.', 403);

      const token = cookieToken(request);
      if (authRoute) {
        if (method === 'POST' && pathname === '/api/auth/challenge') return ok(await auth.challenge(await readJson(request)));
        if (method === 'POST' && pathname === '/api/auth/verify') {
          const session = await auth.verify(await readJson(request));
          headers.set('set-cookie', sessionCookie(session.token, secure));
          return ok({ address: session.address });
        }
        if (method === 'GET' && pathname === '/api/auth/session') return ok({ address: await auth.address(token) });
        if (method === 'POST' && pathname === '/api/auth/logout') {
          await auth.logout(token);
          headers.set('set-cookie', sessionCookie('', secure, 0));
          return ok({});
        }
      }

      if (pathname.startsWith('/api/owner/')) {
        const owner = await auth.address(token);
        await rateLimit(store, method === 'GET' ? 'owner-read' : 'owner-write', owner, method === 'GET' ? 120 : 60, now());
        if (method === 'GET' && pathname === '/api/owner/agents') return ok(await owners.list(owner));
        if (method === 'POST' && pathname === '/api/owner/setup') return ok(await owners.setup(owner, await readJson(request)), 201);
        if (method === 'POST' && pathname === '/api/owner/confirm') {
          const operation = await owners.confirm(owner, await readJson(request));
          if (operation.status === 'pending') await wakeWorker?.();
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
      if (!(error instanceof AppError)) report('http', 'UPSTREAM_UNAVAILABLE');
      const failure = error instanceof AppError ? error : new AppError('UPSTREAM_UNAVAILABLE', 'The service is temporarily unavailable.', 503);
      if (failure.status === 429) headers.set('retry-after', '60');
      if (failure.status === 401 && pathname.startsWith('/api/v1/')) headers.set('www-authenticate', 'Bearer');
      return Response.json({ success: false, error: { code: failure.code, message: failure.message } }, { status: failure.status, headers });
    }
  };
}
