import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { expect, test, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { BridgeTransfers } from '../src/bridge-service.js';
import { NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, hashText, parsePolicy } from '../src/domain.js';
import { createGitHubWake } from '../src/github-wake.js';
import { OwnerOperations } from '../src/owner.js';
import { MemoryStore } from '../src/store.js';
import type { OwnerChain, Settlement } from '../src/stellar-port.js';

test('a bridge submission persists before GitHub dispatch and an identical retry uses the saved burn', async () => {
  const origin = 'https://pay.example';
  const now = () => Date.parse('2026-12-16T12:00:00Z');
  const owner = StrKey.encodeContract(Buffer.alloc(32, 14));
  const otherOwner = StrKey.encodeContract(Buffer.alloc(32, 16));
  const vaultId = StrKey.encodeContract(Buffer.alloc(32, 15));
  const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
  const cookie = 'p'.repeat(43);
  const otherCookie = 'q'.repeat(43);
  const policy = parsePolicy({ mandate: 'Pay for approved research data.', perPayment: '1', daily: '2', weekly: '4', lifetime: '10',
    recipients: [executor], validUntil: '2026-12-30T00:00:00Z' }, now());
  const store = new MemoryStore({
    vaults: [{ id: vaultId, name: 'Research vault', owner, policy, policyVersion: 1 }],
    sessions: [{ address: owner, digest: hashText(cookie), expiresAt: now() + 100_000 },
      { address: otherOwner, digest: hashText(otherCookie), expiresAt: now() + 100_000 }],
  });
  const stellar = { executor, config: { network: NETWORK, networkPassphrase: NETWORK_PASSPHRASE, usdcContract: USDC_CONTRACT,
    usdcIssuer: USDC_ISSUER, executor, rpcUrl: 'https://stellar.example' } } as unknown as OwnerChain & Settlement;
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['6-27']), now,
    relayer: {
      supports: domain => domain === 27,
      async submitMint() { throw new Error('This request cannot submit a destination mint.'); },
      async reconcileMint() { throw new Error('This request cannot inspect ledger receipts.'); },
    },
    iris: {
      async quoteStandard(sourceDomain, destinationDomain, amountUnits) {
        return { sourceDomain, destinationDomain, amountUnits, maxFeeUnits: '0', netAmountUnits: amountUnits,
          minimumFeeBps: 0, finalityThreshold: 2000 };
      },
      async getMessages() { return []; },
    },
  });
  let attempts = 0;
  const transferHash = '0x' + '11'.repeat(32);
  const wakeWorker = createGitHubWake({ token: 'test-token', repository: 'Stellar-Policy-Pay/backend', ref: 'main' }, {
    wait: async () => {},
    async fetch(url, options) {
      expect(url).toBe('https://api.github.com/repos/Stellar-Policy-Pay/backend/actions/workflows/reconcile.yml/dispatches');
      expect(JSON.parse(String(options?.body))).toEqual({ ref: 'main' });
      expect((await store.read()).bridgeTransfers).toMatchObject([{ status: 'awaiting_attestation', sourceTransactionHash: transferHash }]);
      return new Response(null, { status: ++attempts <= 2 ? 503 : 204 });
    },
  });
  const app = createApp({ store, stellar, bridge, appOrigin: origin, now, wakeWorker });
  const request = (path: string, data?: unknown, session = cookie) => app(new Request(origin + path, {
    method: data === undefined ? 'GET' : 'POST',
    headers: { cookie: 'spp_session=' + session, origin, ...(data === undefined ? {} : { 'content-type': 'application/json' }) },
    body: data === undefined ? undefined : JSON.stringify(data),
  }), 'test-device');
  expect((await (await request('/api/owner/bridge/routes')).json()).data.routes).toContainEqual(
    expect.objectContaining({ domain: 6, depositEnabled: true, withdrawEnabled: false }));
  const base = `/api/owner/agents/${vaultId}/bridge-transfers`;
  const response = await request(base, { direction: 'deposit', domain: 6, amount: '1.25', idempotencyKey: 'invoice-one',
    sourceAddress: '0x1234567890123456789012345678901234567890' });
  expect(response.status).toBe(201);
  const { data: { id } } = await response.json();
  expect((await request(base + '/' + id, undefined, otherCookie)).status).toBe(404);
  const submit = base + '/' + id + '/submit';
  expect((await request(submit, { sourceTransactionHash: transferHash })).status).toBe(503);
  const retried = await request(submit, { sourceTransactionHash: transferHash });
  expect(retried.status).toBe(202);
  expect((await retried.json()).data).toMatchObject({ id, status: 'awaiting_attestation', sourceTransactionHash: transferHash });
  expect((await (await request(base)).json()).data).toHaveLength(1);
  expect((await request(submit, { sourceTransactionHash: '0x' + '22'.repeat(32) })).status).toBe(409);
  expect(attempts).toBe(3);
});

test.each(['confirmed', 'unavailable'] as const)('a withdrawal retry wakes saved work when its receipt is %s', async (receipt) => {
  const origin = 'https://pay.example';
  const now = () => Date.parse('2026-12-16T12:00:00Z');
  const owner = StrKey.encodeContract(Buffer.alloc(32, 17));
  const vaultId = StrKey.encodeContract(Buffer.alloc(32, 18));
  const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).publicKey();
  const cookie = 's'.repeat(43);
  const policy = parsePolicy({ mandate: 'Pay approved merchants.', daily: '2', perPayment: '1', weekly: '3', lifetime: '4',
    validUntil: '2026-12-30T00:00:00Z', recipients: [executor] }, now());
  const store = new MemoryStore({
    vaults: [{ id: vaultId, name: 'Demo vault', owner, policy, policyVersion: 1 }],
    sessions: [{ address: owner, digest: hashText(cookie), expiresAt: now() + 100_000 }],
  });
  const maxTime = now() / 1000 + 180;
  const hash = '55'.repeat(32);
  let inspectFails = receipt === 'unavailable';
  const signSponsoredOwner = vi.fn(async () => ({ hash, signedXdr: 'signed-burn', maxTime, preparedLedger: 1 }));
  const stellar = { executor, config: { executor }, signSponsoredOwner,
    async snapshot() { return { owner, token: USDC_CONTRACT, policy }; },
    async prepareOwner() { return { hash, xdr: 'burn', authEntry: 'auth', vaultId, maxTime, preparedLedger: 1 }; },
    async send() {}, async inspectOwner() {
      if (inspectFails) throw new Error('Stellar RPC interrupted');
      return 'confirmed';
    },
  } as unknown as OwnerChain & Settlement;
  const owners = new OwnerOperations(store, stellar, now);
  const bridge = new BridgeTransfers(store, { owners, ready: new Set(['27-6']), now,
    iris: {
      async quoteStandard(sourceDomain, destinationDomain, amountUnits) {
        return { sourceDomain, destinationDomain, amountUnits, maxFeeUnits: '0', netAmountUnits: amountUnits,
          minimumFeeBps: 0, finalityThreshold: 2000 };
      },
      async getMessages() { return []; },
    },
    relayer: { supports: domain => domain === 6,
      async submitMint() { throw new Error('The burn must be attested first.'); },
      async reconcileMint() { throw new Error('The mint has yet to be submitted.'); },
    },
  });
  const { id: transferId, ownerOperation } = await bridge.create(owner, vaultId, { direction: 'withdraw', domain: 6, amount: '1',
    recipient: '0x1234567890123456789012345678901234567890', idempotencyKey: 'withdraw-once' });
  const wakeWorker = vi.fn(async () => {
    expect((await store.read()).operations[0]).toMatchObject({ status: inspectFails ? 'pending' : 'confirmed', transactionHash: hash });
  }).mockRejectedValueOnce(new Error('Both wakes failed.'));
  const app = createApp({ store, stellar, owners, bridge, appOrigin: origin, now, wakeWorker });
  const confirm = () => app(new Request(origin + '/api/owner/confirm', {
    method: 'POST', headers: { 'content-type': 'application/json', origin, cookie: 'spp_session=' + cookie },
    body: JSON.stringify({ id: ownerOperation?.id, signedAuthEntry: 'same-authorization' }),
  }));
  expect((await confirm()).status).toBe(503);
  const retried = await confirm();
  expect(retried.status).toBe(200);
  expect((await retried.json()).data).toEqual({ status: inspectFails ? 'pending' : 'confirmed', vaultId });
  expect(wakeWorker).toHaveBeenCalledTimes(2);
  expect(signSponsoredOwner).toHaveBeenCalledOnce();
  if (inspectFails) {
    inspectFails = false;
    expect((await confirm()).status).toBe(200);
    expect(signSponsoredOwner).toHaveBeenCalledOnce();
  }
  await bridge.runPending();
  expect(await bridge.get(owner, vaultId, transferId)).toMatchObject({ status: 'awaiting_attestation', sourceTransactionHash: hash });
});
