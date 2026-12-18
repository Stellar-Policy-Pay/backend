import { Keypair } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER, parsePolicy, type VaultSnapshot } from '../src/domain.js';
import { OwnerOperations } from '../src/owner.js';
import type { OwnerChain, OwnerIntent } from '../src/stellar-port.js';
import { MemoryStore } from '../src/store.js';

const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
const vaultId = USDC_CONTRACT;
const now = () => Date.parse('2026-12-18T00:00:00Z');
const evmRecipient = '0x5905c9Dea6Ae52AA0947D8F7F218263889eDfC4E';
const basePolicy = { mandate: 'Purchase approved market reports.', perPayment: '5', weekly: '25', lifetime: '100',
  validUntil: '2027-06-01T00:00:00Z', recipients: [owner] };

function fixture(options: { version?: number; bridge?: boolean; daily?: boolean; schemaVersion?: number } = {}) {
  const version = options.version ?? 1;
  const policyInput = { ...basePolicy, ...(options.daily ? { daily: '10' } : {}) };
  const policy = parsePolicy(policyInput, now());
  let snapshot: VaultSnapshot = {
    owner, executor, token: USDC_CONTRACT, policy, policyVersion: version, active: true, paused: false,
    week: 100, ...(options.daily ? { day: 100, dailySpent: '0' } : {}),
    weeklySpent: '0', totalSpent: '0', balance: '100000000',
    ...(options.bridge ? { bridgeDestinations: [] } : {}),
  };
  const journal = { hash: 'a'.repeat(64), signedXdr: 'signed-xdr', maxTime: Math.floor(now() / 1000) + 300, preparedLedger: 400 };
  const store = new MemoryStore({ vaults: [{ id: vaultId, name: 'Compatibility vault', owner, policy, policyVersion: version }] });
  const intents: OwnerIntent[] = [];
  let submitted = false;
  const stellar: OwnerChain = {
    config: { network: NETWORK, networkPassphrase: NETWORK_PASSPHRASE, rpcUrl: 'https://rpc.example',
      usdcContract: USDC_CONTRACT, usdcIssuer: USDC_ISSUER, executor },
    supportsV3: options.schemaVersion === 3,
    async snapshot() { return snapshot; },
    async prepareOwner(_owner, intent) {
      intents.push(intent);
      return { ...journal, xdr: 'unsigned-xdr', vaultId: intent.type === 'setup' ? vaultId : intent.vaultId };
    },
    validateOwnerSignature() { return journal; },
    async send() {
      if (submitted) return;
      const operation = (await store.read()).operations.find(item => item.status === 'pending');
      if (operation?.intent.type === 'configure') {
        snapshot = { ...snapshot, policyVersion: operation.intent.expectedVersion + 1, policy: operation.intent.policy,
          ...(options.bridge ? { bridgeDestinations: operation.intent.policy.destinations?.map(item => ({ domain: item.domain, recipient: item.bytes32 })) ?? [] } : {}) };
      }
      submitted = true;
    },
    async inspectOwner() { return submitted ? 'confirmed' : 'missing'; },
  };
  const owners = new OwnerOperations(store, stellar, now);
  const confirm = async (id: string) => {
    await owners.confirm(owner, { id, signedXdr: 'signed-xdr' });
    return owners.confirm(owner, { id, signedXdr: 'signed-xdr' });
  };
  return { store, owners, confirm, intents, setSnapshot: (change: Partial<VaultSnapshot>) => { snapshot = { ...snapshot, ...change }; } };
}

test('rejects cross-chain destinations on a legacy vault before preparing an owner transaction', async () => {
  const f = fixture();
  await expect(f.owners.action(owner, vaultId, { type: 'configure', ...basePolicy, destinations: [evmRecipient] }))
    .rejects.toMatchObject({ code: 'CCTP_VAULT_UPGRADE_REQUIRED' });
  expect(f.intents).toHaveLength(0);
  expect((await f.store.read()).operations).toHaveLength(0);

  const prepared = await f.owners.action(owner, vaultId, { type: 'configure', ...basePolicy, mandate: 'Purchase only approved regional reports.' });
  await f.confirm(prepared.id);
  const detail = await f.owners.detail(owner, vaultId);
  expect(detail.policy).toMatchObject({ version: 2, synchronized: true, bridgeEnabled: false, destinations: [] });
});

test('a V3 vault with an empty destination list still prepares configure_v3 and stores a new destination', async () => {
  const f = fixture({ bridge: true, daily: true, schemaVersion: 3 });
  const before = await f.owners.detail(owner, vaultId);
  expect(before.policy).toMatchObject({ bridgeEnabled: true, destinations: [] });

  const prepared = await f.owners.action(owner, vaultId,
    { type: 'configure', ...basePolicy, daily: '10', destinations: [`base-sepolia:${evmRecipient}`] });
  expect(f.intents.at(-1)).toMatchObject({ type: 'configure', v3: true });
  await f.confirm(prepared.id);

  const after = await f.owners.detail(owner, vaultId);
  expect(after.policy).toMatchObject({ version: 2, synchronized: true, bridgeEnabled: true });
  expect(after.policy.destinations).toContainEqual(expect.objectContaining({ chain: 'base-sepolia', address: evmRecipient }));
});

test('owner detail reconciles a stale stored policy version only when the on-chain policy matches', async () => {
  const f = fixture();
  const current = parsePolicy(basePolicy, now());
  f.setSnapshot({ policyVersion: 2, policy: current });

  const synced = await f.owners.detail(owner, vaultId);
  expect(synced.policy).toMatchObject({ version: 2, synchronized: true });
  expect((await f.store.read()).vaults[0]?.policyVersion).toBe(2);

  const changed = parsePolicy({ ...basePolicy, mandate: 'Purchase a different set of reports.' }, now());
  f.setSnapshot({ policyVersion: 3, policy: changed });
  const stale = await f.owners.detail(owner, vaultId);
  expect(stale.policy).toMatchObject({ version: 3, synchronized: false });
  expect((await f.store.read()).vaults[0]?.policyVersion).toBe(2);
});

test('vault creation refuses cross-chain destinations when V3 is not configured', async () => {
  const f = fixture();
  await expect(f.owners.setup(owner, { name: 'Legacy deployment', ...basePolicy, destinations: [evmRecipient] }))
    .rejects.toMatchObject({ code: 'CCTP_VAULT_UPGRADE_REQUIRED' });
});
