import { Keypair } from '@stellar/stellar-sdk';
import { getAddress } from 'viem';
import { expect, test } from 'vitest';
import { CCTP_TESTNET_ROUTES } from '../src/bridge/registry.js';
import { parsePolicy } from '../src/domain.js';
import { destinationViews } from '../src/owner.js';

const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4)).publicKey();
const evmRecipient = '0x3610a353f24a5f6c48ba8e2b86b594711f77726b';
const evmRoutes = CCTP_TESTNET_ROUTES.filter(route => route.family === 'evm');
const now = Date.parse('2026-12-18T00:00:00Z');
const basePolicy = {
  mandate: 'Purchase approved research data.', perPayment: '10', weekly: '20', lifetime: '100',
  validUntil: '2027-06-01T00:00:00Z', recipients: [owner],
};

test('expands one bare EVM address across every supported EVM CCTP route', () => {
  const policy = parsePolicy({ ...basePolicy, destinations: [evmRecipient] }, now);
  const checksummed = getAddress(evmRecipient);
  expect(policy.destinations).toHaveLength(evmRoutes.length);
  expect(policy.destinations?.map(item => item.domain)).toEqual(evmRoutes.map(route => route.domain));
  expect(policy.destinations?.every(item => item.family === 'evm' && item.address === checksummed)).toBe(true);
  expect(policy.destinations).toContainEqual(expect.objectContaining({
    domain: 3, chain: 'arbitrum-sepolia', label: 'Arbitrum Sepolia', address: checksummed,
    bytes32: `0x${'0'.repeat(24)}${evmRecipient.slice(2)}`,
  }));

  const views = destinationViews(policy, { bridgeDestinations: policy.destinations?.map(item => ({ domain: item.domain, recipient: item.bytes32 })) });
  expect(views).toHaveLength(evmRoutes.length);
  expect(views).toContainEqual(expect.objectContaining({ domain: 3, chain: 'arbitrum-sepolia', label: 'Arbitrum Sepolia', family: 'evm', address: checksummed }));
});

test('combines bare EVM addresses with chain-specific and non-EVM destinations', () => {
  const solana = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
  const otherEvm = '0x1111111111111111111111111111111111111111';
  const policy = parsePolicy({ ...basePolicy, destinations: [evmRecipient, `base-sepolia:${otherEvm}`, `solana-devnet:${solana}`] }, now);
  expect(policy.destinations).toHaveLength(evmRoutes.length + 2);
  expect(policy.destinations).toContainEqual(expect.objectContaining({ domain: 6, chain: 'base-sepolia', address: getAddress(otherEvm) }));
});

test('rejects duplicate and oversized expanded destination allowlists', () => {
  expect(() => parsePolicy({ ...basePolicy, destinations: [evmRecipient, `base-sepolia:${evmRecipient}`] }, now))
    .toThrow('Each cross-chain destination must be unique.');
  expect(() => parsePolicy({ ...basePolicy, destinations: [
    '0x1111111111111111111111111111111111111111',
    '0x2222222222222222222222222222222222222222',
    '0x3333333333333333333333333333333333333333',
  ] }, now)).toThrow('above the 64-destination vault limit');
});
