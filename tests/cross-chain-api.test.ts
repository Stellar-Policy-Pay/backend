import { Keypair, StrKey } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { createApp } from '../src/app.js';
import { BridgeTransfers } from '../src/bridge-service.js';
import { createCctpRelayer } from '../src/bridge/relayer.js';
import type { CctpVerifiedAttestation } from '../src/bridge/types.js';
import { NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, parsePolicy, type VaultSnapshot } from '../src/domain.js';
import type { Governance } from '../src/genlayer.js';
import { Payments } from '../src/payments.js';
import type { OwnerChain, Settlement, StellarJournal } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';
import { PaymentWorker } from '../src/worker.js';

const origin = 'http://localhost:3000';
const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const vaultId = USDC_CONTRACT;
const evmRecipient = '0x1111111111111111111111111111111111111111';
const evmBytes32 = ('0x' + '0'.repeat(24) + evmRecipient.slice(2)) as `0x${string}`;
const keySecret = 'test-api-key-secret';

function fixture() {
  let time = Date.parse('2026-12-17T10:00:00Z');
  const now = () => time;
  const policy = parsePolicy({ mandate: 'Purchase market data and software subscriptions.',
    perPayment: '10', weekly: '20', lifetime: '100', validUntil: '2027-06-01T00:00:00Z',
    recipients: [owner], destinations: [`base-sepolia:${evmRecipient}`] }, now());
  let snapshot: VaultSnapshot = { owner, executor, token: USDC_CONTRACT, policy, policyVersion: 1, active: true, paused: false,
    week: 100, balance: '100000000', weeklySpent: '0', totalSpent: '0',
    bridgeDestinations: [{ domain: 6, recipient: evmBytes32 }] };
  let sourceSettled = true;
  const journal: StellarJournal = { hash: 'a'.repeat(64), signedXdr: 'signed-xdr', maxTime: Math.floor(now() / 1000) + 300, preparedLedger: 400 };
  const store = new MemoryStore({ vaults: [{ id: vaultId, name: 'Cross-chain agent', owner, policy, policyVersion: 1 }] });
  const stellar: OwnerChain & Settlement = {
    config: { network: NETWORK, networkPassphrase: NETWORK_PASSPHRASE, rpcUrl: 'https://rpc.example', usdcContract: USDC_CONTRACT, usdcIssuer: USDC_ISSUER, executor },
    executor,
    async snapshot() { return snapshot; },
    async preparePayment() { return journal; },
    async send() {},
    async inspectPayment() { return sourceSettled ? 'settled' : 'missing'; },
    async prepareOwner() { throw new Error('unused'); },
    validateOwnerSignature() { throw new Error('unused'); },
    async inspectOwner() { return 'missing'; },
  };
  const iris = {
    async quoteStandard(sourceDomain: number, destinationDomain: number, amountUnits: string) {
      return { sourceDomain, destinationDomain, amountUnits, maxFeeUnits: '1000', netAmountUnits: String(BigInt(amountUnits) - 1000n), minimumFeeBps: 1, finalityThreshold: 2000 as const };
    },
    async getMessages() { return []; },
  };
  const relayer = createCctpRelayer({}, {
    handlers: new Map([[6, {
      async submitMint() { return { transactionHash: '0x' + 'b'.repeat(64) }; },
      async reconcileMint() { return { status: 'confirmed' as const, transactionHash: '0x' + 'b'.repeat(64) }; },
    }]]),
  });
  const bridge = new BridgeTransfers(store, { iris, relayer, ready: new Set(['27-6']) });
  const payments = new Payments(store, stellar, now, { bridge, keySecret });
  const app = createApp({ store, stellar, appOrigin: origin, now, bridge, keySecret });
  const request = (path: string, body?: unknown, headers: Record<string, string> = {}) => app(new Request('http://backend' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { origin, ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), '127.0.0.1');
  return { now, advance: (ms: number) => { time += ms; }, store, stellar, bridge, payments, app, request,
    setSourceSettled: (value: boolean) => { sourceSettled = value; } };
}

test('spend, policy, balance, and explorer routes handle cross-chain requests with idempotency', async () => {
  const f = fixture();
  const apiKey = await f.payments.issueKey(owner, vaultId);
  const auth = { authorization: 'Bearer ' + apiKey };
  const chains = await (await f.request('/api/v1/chains', undefined, auth)).json();
  expect(chains.data.chains).toContainEqual(expect.objectContaining({ chain: 'base-sepolia', spendEnabled: true }));

  const policy = await (await f.request('/api/v1/policy', undefined, auth)).json();
  expect(policy.data).toMatchObject({ vaultId, settlementChain: 'stellar:testnet', backend: 'stellar-vault' });
  expect(JSON.stringify(policy.data)).not.toContain('Purchase market data');
  expect(policy.data).not.toHaveProperty('recipients');

  const balance = await (await f.request('/api/v1/balance', undefined, auth)).json();
  expect(balance.data).toMatchObject({ balance: '10', readyToSpend: true, weeklyRemaining: '20', perTransactionCap: '10' });

  const body = { recipient: evmRecipient, destination_chain: 'base-sepolia', amount: '1',
    service: 'Spotify', purpose: 'Monthly subscription', idempotencyKey: 'spotify-2026-12' };
  const first = await f.request('/api/v1/spend', body, auth);
  expect(first.status).toBe(202);
  expect(first.headers.get('retry-after')).toBe('10');
  const created = (await first.json()).data;
  expect(created).toMatchObject({ status: 'queued', destinationChain: 'base-sepolia', destinationDomain: 6, paid: false });

  const replay = await f.request('/api/v1/spend', body, auth);
  expect(replay.status).toBe(202);
  expect((await replay.json()).data.id).toBe(created.id);
  expect((await f.store.read()).payments).toHaveLength(1);

  const conflict = await f.request('/api/v1/spend', { ...body, amount: '2' }, auth);
  expect(conflict.status).toBe(409);
  expect((await conflict.json()).error.code).toBe('IDEMPOTENCY_CONFLICT');

  const recovered = await (await f.request('/api/v1/requests/recover', { idempotencyKey: body.idempotencyKey }, auth)).json();
  expect(recovered.data.id).toBe(created.id);

  const status = await (await f.request('/api/v1/requests/' + created.id, undefined, auth)).json();
  expect(status.data.id).toBe(created.id);

  const explorer = await (await f.request('/api/explorer/requests?q=Spotify')).json();
  expect(explorer.data).toHaveLength(1);
  expect(explorer.data[0]).toMatchObject({ id: created.id, service: 'Spotify', paid: false });
  expect(explorer.data[0]).not.toHaveProperty('recipients');
  const detail = await (await f.request('/api/explorer/requests/' + created.id)).json();
  expect(detail.data.id).toBe(created.id);
});

test('worker bridges an approved cross-chain payment from Stellar burn to destination mint', async () => {
  const f = fixture();
  const apiKey = await f.payments.issueKey(owner, vaultId);
  const created = await f.payments.create(apiKey, { recipient: evmRecipient, destination_chain: 'base-sepolia', amount: '1',
    service: 'Spotify', purpose: 'Monthly subscription', idempotencyKey: 'bridge-1' });
  await f.store.update(state => ({ ...state, payments: state.payments.map(payment => payment.id === created.id
    ? { ...payment, status: 'approved', decision: 'approved', genlayerHash: '0x' + 'c'.repeat(64) } : payment) }));
  const governance: Governance = {
    async submit() { throw new Error('unused'); }, async inspect() { return 'succeeded'; },
    async rebroadcast() {}, async read() { return ''; },
  };
  let attestationCalls = 0;
  const hex = (value: string) => value as `0x${string}`;
  const zero = hex('0x' + '0'.repeat(64));
  const attestation: CctpVerifiedAttestation = {
    intent: { direction: 'withdrawal' as const, registryVersion: 1, sourceDomain: 27, destinationDomain: 6,
      sourceAddress: vaultId, destinationAddress: evmRecipient, amountUnits: '1000000', maxFeeUnits: '1000',
      finalityThreshold: 2000 as const, sender: zero, recipient: zero,
      destinationCaller: zero, burnToken: zero,
      mintRecipient: evmBytes32, messageSender: zero, hookData: '0x' },
    nonce: hex('0x' + 'd'.repeat(64)), message: '0x1234', attestation: '0xabcd', feeUnits: '1000', netAmountUnits: '999000',
  };
  const worker = new PaymentWorker(f.store, f.stellar, governance, f.now, () => {}, {
    iris: { async quoteStandard() { throw new Error('unused'); }, async getMessages() { attestationCalls++; return []; } },
    relayer: createCctpRelayer({}, { handlers: new Map([[6, {
      async prepareMint() { return { transactionHash: '0x' + 'e'.repeat(64) }; },
      async reconcileMint() { return { status: 'confirmed' as const, transactionHash: '0x' + 'e'.repeat(64) }; },
      async submitMint() { return { transactionHash: '0x' + 'e'.repeat(64) }; },
    }]]) }),
  });
  // First worker pass sends bridge_pay and reconciles the source burn.
  await worker.runOnce();
  f.advance(10_000);
  await worker.runOnce();
  let record = (await f.store.read()).payments.find(payment => payment.id === created.id)!;
  expect(record.status).toBe('bridging');
  expect(record.bridge).toMatchObject({ status: 'awaiting_attestation', destinationDomain: 6, sourceTransactionHash: 'a'.repeat(64) });
  // Replace the bridge attestation stage with a resolved attestation to exercise destination minting.
  await f.store.update(state => ({ ...state, payments: state.payments.map(payment => payment.id === created.id
    ? { ...payment, bridge: { ...payment.bridge!, status: 'minting', attestation } } : payment) }));
  f.advance(10_000);
  await worker.runOnce();
  f.advance(10_000);
  await worker.runOnce();
  record = (await f.store.read()).payments.find(payment => payment.id === created.id)!;
  expect(record.status).toBe('settled');
  expect(record.bridge).toMatchObject({ status: 'complete', destinationTransactionHash: '0x' + 'e'.repeat(64) });
  expect(attestationCalls).toBe(0);
  const view = await f.payments.get(apiKey, created.id);
  expect(view).toMatchObject({ status: 'settled', paid: true, destinationChain: 'base-sepolia' });
  expect(view.destinationExplorerUrl).toContain('base-sepolia.blockscout.com');
});
