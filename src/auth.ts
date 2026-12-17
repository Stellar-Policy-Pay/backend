import { timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import { Keypair } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { AppError, NETWORK, accountAddress, hashText, parse, secret } from './domain.js';
import { assertStorageCapacity, prune, type AtomicStore } from './store.js';

// One-use challenge and hashed session pattern adapted from AgentPay (MIT).
const CHALLENGE_MS = 5 * 60 * 1000;
export const SESSION_MS = 12 * 60 * 60 * 1000;
export const sessionCookieName = 'spp_session';
export const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const signatureSchema = z.string().regex(/^(?:[A-Za-z0-9+/]{86}==|(?:0x)?[a-fA-F0-9]{128})$/);
const challengeSchema = z.strictObject({ address: accountAddress });
const proofSchema = z.strictObject({ address: accountAddress, challengeId: opaqueId, signature: signatureSchema });

function decodeSignature(signature: string) {
  return signature.endsWith('==') ? Buffer.from(signature, 'base64') : Buffer.from(signature.replace(/^0x/, ''), 'hex');
}

export class OwnerAuth {
  constructor(private readonly store: AtomicStore, private readonly origin: string, private readonly now = Date.now) {}

  async challenge(input: unknown) {
    const { address } = parse(challengeSchema, input);
    const challengeId = secret();
    const now = this.now();
    const expiresAt = now + CHALLENGE_MS;
    const message = ['Sign in to Stellar Policy Pay', `Origin: ${this.origin}`, `Wallet: ${address}`,
      `Network: ${NETWORK}`, `Challenge: ${challengeId}`, `Expires: ${new Date(expiresAt).toISOString()}`].join('\n');
    await this.store.update(state => {
      const current = prune(state, now);
      if (current.challenges.filter(item => item.address === address).length >= 5)
        throw new AppError('CHALLENGE_LIMIT', 'Use an existing sign-in challenge or wait five minutes.', 429);
      const next = { ...current, challenges: [...current.challenges, { id: challengeId, address, message, expiresAt }] };
      assertStorageCapacity(next);
      return next;
    });
    return { challengeId, message };
  }

  async verify(input: unknown) {
    const { address, challengeId, signature } = parse(proofSchema, input);
    const challenge = (await this.store.read()).challenges.find(item => item.id === challengeId && item.address === address && item.expiresAt > this.now());
    if (!challenge) throw new AppError('CHALLENGE_EXPIRED', 'The sign-in challenge expired or was already used.', 401);
    if (!Keypair.fromPublicKey(address).verifyMessage(challenge.message, decodeSignature(signature)))
      throw new AppError('INVALID_SIGNATURE', 'The wallet signature does not match this sign-in challenge.', 401);
    const token = secret();
    await this.store.update(state => {
      const now = this.now();
      const current = prune(state, now);
      if (!current.challenges.some(item => item.id === challenge.id && item.address === address))
        throw new AppError('CHALLENGE_EXPIRED', 'The sign-in challenge expired or was already used.', 401);
      return { ...current, challenges: current.challenges.filter(item => item.id !== challenge.id),
        sessions: [...current.sessions, { address, digest: hashText(token), expiresAt: now + SESSION_MS }] };
    });
    return { address, token };
  }

  async address(token: string | undefined) {
    const digest = token && opaqueId.safeParse(token).success ? hashText(token) : undefined;
    const state = digest ? await this.store.read() : undefined;
    const session = state?.sessions.find(item => item.digest === digest && item.expiresAt > this.now());
    if (!session) throw new AppError('UNAUTHORIZED', 'Sign in with your owner wallet.', 401);
    return session.address;
  }

  async logout(token: string | undefined) {
    if (!token || !opaqueId.safeParse(token).success) return;
    const digest = hashText(token);
    await this.store.update(state => ({ ...state, sessions: state.sessions.filter(item => item.digest !== digest) }));
  }
}

export async function rateLimit(store: AtomicStore, scope: string, address: string, limit: number, now: number) {
  const key = hashText(scope + '\n' + address);
  await store.update(state => {
    const active = state.rateWindows.filter(window => window.endsAt > now);
    const existing = active.find(window => window.key === key);
    if ((existing?.count ?? 0) >= limit) {
      const retryAfterSeconds = existing ? Math.max(1, Math.ceil((existing.endsAt - now) / 1000)) : 60;
      throw new AppError('RATE_LIMITED', `Too many requests. Retry in ${retryAfterSeconds} seconds.`, 429, retryAfterSeconds);
    }
    // Expired windows are removed on every update. Reserve the document margin for chain recovery.
    if (!existing && active.length >= 2000) throw new AppError('RATE_LIMITED', 'Too many concurrent clients. Retry shortly.', 429, 30);
    const next = existing ? { ...existing, count: existing.count + 1 } : { key, endsAt: now + 60_000, count: 1 };
    return { ...state, rateWindows: [...active.filter(window => window.key !== key), next] };
  });
}

export function clientAddress(headers: Headers, transportAddress: string, proxyToken?: string) {
  const ip = headers.get('x-spp-client-ip');
  const token = headers.get('x-spp-proxy-token');
  if (!proxyToken || !ip || !isIP(ip) || token?.length !== proxyToken.length) return transportAddress;
  const supplied = Buffer.from(token);
  const expected = Buffer.from(proxyToken);
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? ip : transportAddress;
}
