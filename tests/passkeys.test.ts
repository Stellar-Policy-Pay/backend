import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { isoCBOR } from '@simplewebauthn/server/helpers';
import { StrKey } from '@stellar/stellar-sdk';
import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { Passkeys } from '../src/passkeys.js';
import type { OwnerChain, Settlement } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';

const origin = 'https://vault.example';
const address = StrKey.encodeContract(Buffer.alloc(32, 5));
const credential = Buffer.alloc(32, 6);
const credentialId = credential.toString('base64url');
const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const jwk = publicKey.export({ format: 'jwk' });
const coordinates = [Buffer.from(jwk.x!, 'base64url'), Buffer.from(jwk.y!, 'base64url')];
type Cbor = Parameters<typeof isoCBOR.encode>[0];
const cose = isoCBOR.encode(new Map<string | number, Cbor>([[1, 2], [3, -7], [-1, 1], [-2, coordinates[0]!], [-3, coordinates[1]!]]));
const sha256 = (value: string | Uint8Array) => createHash('sha256').update(value).digest();

function data(challenge: string, type: string, expectedOrigin = origin) {
  return Buffer.from(JSON.stringify({ challenge, type, origin: expectedOrigin }));
}

function authData(flags: number) {
  return Buffer.concat([sha256('vault.example'), Buffer.of(flags), Buffer.alloc(4)]);
}

function registration(challenge: string, expectedOrigin = origin) {
  const authenticatorData = Buffer.concat([authData(0x45), Buffer.alloc(16), Buffer.of(0, 32), credential, cose]);
  const attestationObject = isoCBOR.encode(new Map<string | number, Cbor>([
    ['fmt', 'none'], ['attStmt', new Map<string | number, Cbor>()], ['authData', authenticatorData],
  ]));
  return { id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, response: {
    clientDataJSON: data(challenge, 'webauthn.create', expectedOrigin).toString('base64url'),
    attestationObject: Buffer.from(attestationObject).toString('base64url'),
  } };
}

function assertion(challenge: string) {
  const clientData = data(challenge, 'webauthn.get');
  const authenticatorData = authData(0x05);
  const signature = sign('sha256', Buffer.concat([authenticatorData, sha256(clientData)]), privateKey);
  return { id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, response: {
    clientDataJSON: clientData.toString('base64url'), authenticatorData: authenticatorData.toString('base64url'),
    signature: signature.toString('base64url'),
  } };
}

test('a verified passkey can resume its account deployment and sign in exactly once per challenge', async () => {
  let confirmed = false;
  const store = new MemoryStore();
  const passkeys = new Passkeys(store, origin, {
    deployerAddress: 'test-deployer', accountAddress: () => address,
    async prepareAccount(_id, p256) {
      expect(Buffer.from(p256)).toEqual(Buffer.concat([Buffer.of(4), ...coordinates]));
      return { address, journal: { hash: '2'.repeat(64), signedXdr: 'deployment', maxTime: 900, preparedLedger: 1 } };
    },
    async send() {},
    async inspectOwner() { return confirmed ? 'confirmed' : 'missing'; },
  }, () => 10_000);
  const { id, options } = await passkeys.options({ mode: 'register' });
  await expect(passkeys.verify({ id, response: registration(options.challenge, 'https://wrong.example') }))
    .rejects.toMatchObject({ code: 'INVALID_PASSKEY' });
  await expect(passkeys.verify({ id, response: registration(options.challenge) }))
    .resolves.toMatchObject({ address, status: 'pending', credentialId });
  confirmed = true;
  const login = await passkeys.options({ mode: 'login' });
  const response = assertion(login.options.challenge);
  const session = await passkeys.verify({ id: login.id, response });
  expect(session).toMatchObject({ address, status: 'ready', publicKey: Buffer.concat([Buffer.of(4), ...coordinates]).toString('hex') });
  await expect(passkeys.identity(address)).resolves.toMatchObject({ address, credentialId });
  await expect(passkeys.identity('different-address')).resolves.toEqual({ address: 'different-address' });
  expect(session.status === 'ready' && session.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
  await expect(passkeys.verify({ id: login.id, response })).rejects.toMatchObject({ code: 'CHALLENGE_EXPIRED' });
});

test('a deployment with an unverifiable receipt releases the fee sponsor for other valid enrollments', async () => {
  const now = () => 10_000;
  const store = new MemoryStore({ passkeys: [{ id: credentialId, address, publicKey: '',
    p256: Buffer.concat([Buffer.of(4), ...coordinates]).toString('hex'), counter: 0,
    deployment: { hash: '2'.repeat(64), signedXdr: 'deployment', maxTime: 10, preparedLedger: 1 } }] });
  const passkeys = new Passkeys(store, origin, {
    deployerAddress: 'test-deployer', accountAddress: () => address,
    async prepareAccount() { throw new Error('Do not redeploy the account without verifying its history.'); },
    async send() {},
    async inspectOwner() { return 'verification_failed'; },
  }, now);
  await passkeys.runPending();
  expect((await store.read()).passkeys?.[0]).toMatchObject({ verificationFailed: true, deployment: undefined });
  await expect(passkeys.runPending()).resolves.toBeUndefined();
});

test('a failed deployment preparation lets another enrollment use the sponsor', async () => {
  let now = 10_000;
  const secondId = Buffer.alloc(32, 7).toString('base64url');
  const secondAddress = StrKey.encodeContract(Buffer.alloc(32, 7));
  const record = { publicKey: '', p256: Buffer.concat([Buffer.of(4), ...coordinates]).toString('hex'), counter: 0 };
  const store = new MemoryStore({ passkeys: [
    { ...record, id: credentialId, address },
    { ...record, id: secondId, address: secondAddress },
  ] });
  const prepareAccount = vi.fn(async (id: string) => {
    if (id === credentialId) throw new Error('Deployment simulation unavailable for this account');
    return { address: secondAddress, journal: { hash: '3'.repeat(64), signedXdr: 'deployment', maxTime: 900, preparedLedger: 1 } };
  });
  const passkeys = new Passkeys(store, origin, {
    deployerAddress: 'test-deployer', accountAddress: () => secondAddress, prepareAccount,
    async send() {},
    async inspectOwner() { return 'confirmed'; },
  }, () => now);

  await expect(passkeys.runPending()).rejects.toThrow('Deployment simulation unavailable');
  await passkeys.runPending();
  expect(prepareAccount.mock.calls).toEqual([[credentialId, expect.any(Uint8Array)], [secondId, expect.any(Uint8Array)]]);
  expect((await store.read()).passkeys?.[1]).toMatchObject({ id: secondId, ready: true });
  now += 60_000;
  await expect(passkeys.runPending()).rejects.toThrow('Deployment simulation unavailable');
  expect(prepareAccount).toHaveBeenCalledTimes(3);
});

test('dispatches reconciliation for a saved passkey when preparing the Stellar deployment fails', async () => {
  const now = () => 10_000;
  const store = new MemoryStore();
  const report = vi.fn();
  const prepareAccount = vi.fn().mockRejectedValueOnce(new Error('RPC interruption')).mockResolvedValueOnce({
    address, journal: { hash: '2'.repeat(64), signedXdr: 'deployment', maxTime: 900, preparedLedger: 1 },
  });
  const chain = { deployerAddress: 'test-deployer', accountAddress: () => address, prepareAccount,
    async send() {}, async inspectOwner() { return 'confirmed' as const; } };
  const passkeys = new Passkeys(store, origin, chain, now, report);
  const wakeWorker = vi.fn(async () => {
    expect((await store.read()).passkeys).toMatchObject([{ id: credentialId, address }]);
  });
  const { id, options } = await passkeys.options({ mode: 'register' });
  const app = createApp({ store, stellar: {} as OwnerChain & Settlement, appOrigin: origin, passkeys, wakeWorker, now });
  const response = await app(new Request(origin + '/api/auth/passkey/verify', {
    method: 'POST', headers: { 'content-type': 'application/json', origin },
    body: JSON.stringify({ id, response: registration(options.challenge) }),
  }));
  expect(response.status).toBe(200);
  expect((await response.json()).data).toMatchObject({ address, status: 'pending' });
  expect(response.headers.has('set-cookie')).toBe(false);
  expect(wakeWorker).toHaveBeenCalledOnce();
  expect(report).toHaveBeenCalledWith('passkey', 'ACCOUNT_DEPLOYMENT_PENDING');
  await passkeys.runPending();
  expect((await store.read()).passkeys).toMatchObject([{ id: credentialId, ready: true }]);
});

test('trusted frontend requests have independent passkey limits behind one proxy connection', async () => {
  const proxyToken = 'p'.repeat(43);
  const store = new MemoryStore();
  const passkeys = { options: vi.fn(async () => ({ id: 'example', options: {} })) } as unknown as Passkeys;
  const app = createApp({
    store, stellar: {} as OwnerChain & Settlement, appOrigin: origin, passkeys, frontendProxyToken: proxyToken,
  });
  const options = (ip: string, token = proxyToken) => app(new Request(origin + '/api/auth/passkey/options', {
    method: 'POST', headers: { origin, 'content-type': 'application/json', 'x-spp-client-ip': ip, 'x-spp-proxy-token': token },
    body: '{"mode":"login"}',
  }), '192.0.2.1');

  for (let i = 0; i < 12; i++) expect((await options('198.51.100.2')).status).toBe(200);
  expect((await options('198.51.100.2')).status).toBe(429);
  expect((await options('2001:db8::2')).status).toBe(200);

  for (let i = 0; i < 12; i++) expect((await options('198.51.100.3', 'different-token')).status).toBe(200);
  expect((await options('198.51.100.4', 'different-token')).status).toBe(429);
  expect((await options('198.51.100.3, 198.51.100.4')).status).toBe(429);
});
