import { Keypair } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, parsePolicy } from '../src/domain.js';
import type { OwnerChain, Settlement } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';

const origin = 'http://localhost:3000';
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const vaultId = USDC_CONTRACT;
const policyInput = { mandate: 'Purchase market reports.', perPayment: '10', weekly: '20', lifetime: '30', validUntil: '2027-01-01T00:00:00.000Z', recipients: [owner.publicKey()] };

function fixture(wakeWorker?: () => Promise<void>) {
  const now = () => Date.parse('2026-11-28T20:00:00Z');
  const policy = parsePolicy(policyInput, now());
  let snapshot = { owner: owner.publicKey(), executor, token: USDC_CONTRACT, policy, policyVersion: 1, active: true, paused: false,
    week: Math.floor(now() / (7 * 24 * 3600 * 1000)), balance: '100000000', weeklySpent: '0', totalSpent: '0' };
  const journal = { hash: 'a'.repeat(64), signedXdr: 'signed-xdr', maxTime: Math.floor(now() / 1000) + 300, preparedLedger: 400 };
  const store = new MemoryStore();
  let submitted = false;
  const stellar: OwnerChain & Settlement = {
    config: { network: NETWORK, networkPassphrase: NETWORK_PASSPHRASE, rpcUrl: 'https://rpc.example', usdcContract: USDC_CONTRACT, usdcIssuer: USDC_ISSUER, executor },
    executor,
    async snapshot() { return snapshot; },
    async prepareOwner() { submitted = false; return { ...journal, xdr: 'unsigned-xdr', vaultId }; },
    validateOwnerSignature() { return journal; },
    async send(record) {
      const operation = (await store.read()).operations.find(item => item.status === 'pending');
      expect(operation?.journal).toEqual(record);
      if (!submitted && operation?.intent.type === 'pause') snapshot = { ...snapshot, paused: true, policyVersion: snapshot.policyVersion + 1 };
      if (!submitted && operation?.intent.type === 'revoke') snapshot = { ...snapshot, paused: false, active: false, policyVersion: snapshot.policyVersion + 1 };
      if (!submitted && operation?.intent.type === 'configure') snapshot = { ...snapshot, paused: false, active: true, policyVersion: operation.intent.expectedVersion + 1, policy: operation.intent.policy };
      submitted = true;
    },
    async inspectOwner() { return submitted ? 'confirmed' : 'missing'; },
    async preparePayment() { return journal; },
    async inspectPayment() { return 'missing'; },
  };
  const app = createApp({ store, stellar, appOrigin: origin, now, wakeWorker });
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => app(new Request('http://backend' + path, {
    method: body === undefined ? 'GET' : 'POST', headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), '127.0.0.1');
  return { request, store, app, setSnapshot: (change: Partial<typeof snapshot>) => { snapshot = { ...snapshot, ...change }; } };
}

async function signIn(f: ReturnType<typeof fixture>, wallet: Keypair = owner) {
  const address = wallet.publicKey();
  const { data: challenge } = await (await f.request('/api/auth/challenge', { address })).json();
  const signature = Buffer.from(wallet.signMessage(challenge.message)).toString('base64');
  const cookie = (await f.request('/api/auth/verify', { address, challengeId: challenge.challengeId, signature })).headers.get('set-cookie')!;
  return { cookie };
}

async function setup(f: ReturnType<typeof fixture>, headers: { cookie: string }) {
  const { data: prepared } = await (await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput }, headers)).json();
  const body = { id: prepared.id, signedXdr: 'signed-xdr' };
  await f.request('/api/owner/confirm', body, headers);
  await f.request('/api/owner/confirm', body, headers);
}

test('retries a payment wakeup without creating another durable request', async () => {
  let wakes = 0;
  const f = fixture(async () => {
    wakes++;
    if (wakes === 2) throw new Error('queue temporarily unavailable');
  });
  const wallet = await signIn(f);
  await setup(f, wallet);
  expect(wakes).toBe(1);
  const { data: { apiKey } } = await (await f.request('/api/owner/agents/' + vaultId + '/credentials', {}, wallet)).json();
  const agent = { authorization: 'Bearer ' + apiKey };
  const payment = { recipient: owner.publicKey(), amount: '1', service: 'Data', purpose: 'Market report', idempotencyKey: 'queue-retry-1' };
  const first = await f.request('/api/v1/payments', payment, agent);
  expect(first.status).toBe(503);
  const second = await f.request('/api/v1/payments', payment, agent);
  expect(second.status).toBe(202);
  expect((await f.store.read()).payments).toHaveLength(1);
  expect(wakes).toBe(3);
});

test('owner wallet challenges are one-use and origin-bound', async () => {
  const f = fixture();
  const address = owner.publicKey();
  expect((await f.request('/api/auth/challenge', { address }, { origin: 'https://different.example' })).status).toBe(403);
  const challenge = await (await f.request('/api/auth/challenge', { address })).json();
  expect(challenge.data.message).toContain(origin);
  const signature = Buffer.from(owner.signMessage(challenge.data.message)).toString('base64');
  const proof = { address, challengeId: challenge.data.challengeId, signature };
  const [a, b] = await Promise.all([f.request('/api/auth/verify', proof), f.request('/api/auth/verify', proof)]);
  expect([a.status, b.status].sort()).toEqual([200, 401]);
  const cookie = (a.ok ? a : b).headers.get('set-cookie')!;
  expect(cookie).toContain('HttpOnly');
  expect(cookie).toContain('SameSite=Strict');
  expect(await (await f.request('/api/auth/session', undefined, { cookie })).json()).toEqual({ success: true, data: { address } });
  expect((await f.request('/api/auth/logout', {}, { cookie })).status).toBe(200);
  expect((await f.request('/api/auth/session', undefined, { cookie })).status).toBe(401);
});

test('the HTTP owner flow confirms exact prepared XDR and scopes rotated agent credentials', async () => {
  const f = fixture();
  const address = owner.publicKey();
  const headers = await signIn(f);
  const { data: prepared } = await (await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput }, headers)).json();
  expect(prepared.xdr).toBe('unsigned-xdr');
  const body = { id: prepared.id, signedXdr: 'signed-xdr' };
  expect(await (await f.request('/api/owner/confirm', body, headers)).json()).toEqual({ success: true, data: { status: 'pending', vaultId } });
  expect(await (await f.request('/api/owner/confirm', body, headers)).json()).toEqual({ success: true, data: { status: 'confirmed', vaultId } });
  const { data: detail } = await (await f.request('/api/owner/agents/' + vaultId, undefined, headers)).json();
  expect(detail).toMatchObject({ agent: { vaultId, name: 'Market agent', status: 'active' }, policy: { ...policyInput, version: 1 }, balance: '10' });
  const credentials = '/api/owner/agents/' + vaultId + '/credentials';
  const first = (await (await f.request(credentials, {}, headers)).json()).data.apiKey;
  const next = (await (await f.request(credentials, {}, headers)).json()).data.apiKey;
  const payment = '/api/v1/payments';
  expect((await f.request(payment, undefined, { authorization: 'Bearer ' + first })).status).toBe(401);
  const pay = { recipient: address, amount: '3', service: 'Data', purpose: 'Market report', idempotencyKey: 'report-1' };
  const agent = { authorization: 'Bearer ' + next };
  const response = await f.request(payment, pay, agent);
  expect(response.status).toBe(202);
  const { data } = await response.json();
  expect(data).toMatchObject({ status: 'queued', vaultId, amount: '3', amountUnits: '30000000' });
  expect(await (await f.request(payment + '/' + data.id, undefined, agent)).json()).toEqual({ success: true, data });
  expect(await (await f.request(payment, undefined, agent)).json()).toEqual({ success: true, data: [data] });
});

test('pause and revoke advance the confirmed policy version and an owner can install a new mandate', async () => {
  const f = fixture();
  const headers = await signIn(f);
  await setup(f, headers);
  const route = '/api/owner/agents/' + vaultId;
  const perform = async (action: object) => {
    const { data } = await (await f.request(route + '/actions', action, headers)).json();
    const body = { id: data.id, signedXdr: 'action-xdr' };
    expect((await f.request('/api/owner/confirm', body, headers)).ok).toBe(true);
    expect((await (await f.request('/api/owner/confirm', body, headers)).json()).data.status).toBe('confirmed');
  };
  await perform({ type: 'pause' });
  expect((await (await f.request(route, undefined, headers)).json()).data).toMatchObject({ agent: { status: 'paused' }, policy: { version: 2 } });
  await perform({ type: 'revoke' });
  expect((await (await f.request('/api/owner/agents', undefined, headers)).json()).data).toEqual([{ vaultId, name: 'Market agent', status: 'revoked' }]);
  const mandate = 'Purchase only weekly regional reports.';
  await perform({ type: 'configure', ...policyInput, mandate });
  expect((await (await f.request(route, undefined, headers)).json()).data).toMatchObject({ agent: { status: 'active' }, policy: { version: 4, mandate } });
});

test('an older confirmed owner receipt clears its lock while a newer chain policy stays recoverable', async () => {
  const f = fixture();
  const headers = await signIn(f);
  await setup(f, headers);
  const route = '/api/owner/agents/' + vaultId;
  const action = async (request: object) => {
    const prepared = await f.request(route + '/actions', request, headers);
    expect(prepared.status).toBe(201);
    const { data } = await prepared.json();
    const signing = { id: data.id, signedXdr: 'action-xdr' };
    expect((await f.request('/api/owner/confirm', signing, headers)).ok).toBe(true);
    return signing;
  };
  const pause = await action({ type: 'pause' });
  const direct = parsePolicy({ ...policyInput, mandate: 'A policy changed on-chain.' }, Date.parse('2026-11-28T20:00:00Z'));
  f.setSnapshot({ paused: false, policyVersion: 3, policy: direct });
  expect((await (await f.request('/api/owner/confirm', pause, headers)).json()).data.status).toBe('confirmed');
  expect((await (await f.request(route, undefined, headers)).json()).data.policy).toMatchObject({ version: 3, mandate: '', textAvailable: false });
  const configure = await action({ type: 'configure', ...policyInput });
  expect((await (await f.request('/api/owner/confirm', configure, headers)).json()).data.status).toBe('confirmed');
  expect((await (await f.request(route, undefined, headers)).json()).data.policy).toMatchObject({ version: 4, mandate: policyInput.mandate, textAvailable: true });
});

test('cross-owner reads and changes stay private and a saved signed transaction cannot be replaced', async () => {
  const f = fixture();
  const first = await signIn(f);
  const second = await signIn(f, Keypair.fromRawEd25519Seed(Buffer.alloc(32, 11)));
  await setup(f, first);
  const path = '/api/owner/agents/' + vaultId;
  expect((await f.request(path, undefined, second)).status).toBe(404);
  expect((await f.request(path + '/credentials', {}, second)).status).toBe(404);
  expect((await f.request(path + '/actions', { type: 'revoke' }, second)).status).toBe(404);
  const { data } = await (await f.request(path + '/actions', { type: 'withdraw', amount: '0.1' }, first)).json();
  const body = { id: data.id, signedXdr: 'action-xdr' };
  expect((await f.request('/api/owner/confirm', body, second)).status).toBe(404);
  expect((await f.request('/api/owner/confirm', body, first)).ok).toBe(true);
  const conflict = await f.request('/api/owner/confirm', { ...body, signedXdr: 'different-xdr' }, first);
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe('SIGNED_XDR_CHANGED');
});

test('validates JSON, signatures, decimal amounts and browser CORS before accepting commands', async () => {
  const f = fixture();
  const address = owner.publicKey();
  const route = 'http://backend/api/auth/challenge';
  const send = (body: string, type: string) => f.app(new Request(route, { method: 'POST', body, headers: { origin, 'content-type': type } }));
  const cors = await f.app(new Request(route, { method: 'OPTIONS', headers: { origin } }));
  expect(cors.status).toBe(204);
  expect(cors.headers.get('access-control-allow-origin')).toBe(origin);
  expect(cors.headers.get('access-control-allow-headers')).toContain('Idempotency-Key');
  expect((await send('{', 'application/json')).status).toBe(400);
  expect((await send('null', 'text/plain')).status).toBe(415);
  expect((await send('"' + 'a'.repeat(145_000) + '"', 'application/json')).status).toBe(413);
  expect((await f.request('/api/auth/challenge', { address: 'not-a-wallet' })).status).toBe(400);
  const { data } = await (await f.request('/api/auth/challenge', { address })).json();
  expect((await f.request('/api/auth/verify', { address, challengeId: data.challengeId, signature: Buffer.alloc(64).toString('base64') })).status).toBe(401);
  const headers = await signIn(f);
  expect((await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput, perPayment: '31' }, headers)).status).toBe(400);
  expect((await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput, perPayment: '0' }, headers)).status).toBe(400);
  expect((await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput, validUntil: '2025-01-01T00:00:00.000Z' }, headers)).status).toBe(400);
  expect((await f.request('/api/owner/setup', { name: 'Market agent', ...policyInput, recipients: [address, address] }, headers)).status).toBe(400);
});

test('accepts an Idempotency-Key header and keeps header-only retries on the same request', async () => {
  const f = fixture();
  const headers = await signIn(f);
  await setup(f, headers);
  const { data: { apiKey } } = await (await f.request('/api/owner/agents/' + vaultId + '/credentials', {}, headers)).json();
  const agent = { authorization: 'Bearer ' + apiKey, 'idempotency-key': 'header-retry-1' };
  const payment = { recipient: owner.publicKey(), amount: '1', service: 'Data', purpose: 'Market report' };
  const first = await f.request('/api/v1/payments', payment, agent);
  expect(first.status).toBe(202);
  const firstBody = await first.json();
  const replay = await f.request('/api/v1/payments', payment, agent);
  expect(replay.status).toBe(202);
  expect((await replay.json()).data.id).toBe(firstBody.data.id);
  expect((await f.store.read()).payments).toHaveLength(1);
});

test('one owner hitting their rate limit leaves another authenticated owner behind the same proxy unaffected', async () => {
  const f = fixture();
  const first = await signIn(f);
  const second = await signIn(f, Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12)));
  const path = '/api/owner/agents';
  const requests = Array.from({ length: 121 }, () => f.request(path, undefined, first));
  const responses = await Promise.all(requests);
  expect(responses.filter(response => response.status === 429)).toHaveLength(1);
  expect((await f.request(path, undefined, second)).status).toBe(200);
});

test('a policy draft prepared from a stale on-chain version cannot overwrite a newer policy', async () => {
  const f = fixture();
  const session = await signIn(f);
  await setup(f, session);
  f.setSnapshot({ policyVersion: 2 });
  const path = '/api/owner/agents/' + vaultId + '/actions';
  const draft = { type: 'configure', ...policyInput, mandate: 'Purchase reports from approved vendors.' };
  const stale = await f.request(path, { ...draft, expectedVersion: 1 }, session);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: 'POLICY_CHANGED' } });
  expect((await f.request(path, { ...draft, expectedVersion: 2 }, session)).status).toBe(201);
});

test('an owner command prepared in a stale tab cannot run under the new browser session', async () => {
  const f = fixture();
  const session = await signIn(f);
  const differentOwner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 18)).publicKey();
  const body = { name: 'Market agent', ...policyInput };
  const stale = await f.request('/api/owner/setup', body, { ...session, 'x-spp-expected-owner': differentOwner });
  expect(stale.status).toBe(401);
  expect(await stale.json()).toMatchObject({ error: { code: 'OWNER_SESSION_CHANGED' } });
  expect((await f.store.read()).operations).toEqual([]);
  expect((await f.request('/api/owner/setup', body, { ...session, 'x-spp-expected-owner': owner.publicKey() })).status).toBe(201);
});
