import { Keypair } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { parsePolicy, USDC_CONTRACT } from '../src/domain.js';
import { assertLimits } from '../src/payments.js';

const now = Date.parse('2026-12-16T10:00:00Z');
const merchant = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const input = { mandate: 'Pay approved data providers.', perPayment: '2', daily: '3', weekly: '5', lifetime: '20',
  validUntil: '2026-12-31T00:00:00Z', recipients: [merchant] };

test('daily budgets sit between the per-payment and weekly budgets', () => {
  expect(parsePolicy(input, now).dailyUnits).toBe('30000000');
  expect(() => parsePolicy({ ...input, daily: '1' }, now)).toThrow('daily budget');
  expect(() => parsePolicy({ ...input, daily: '6' }, now)).toThrow('daily budget');
});

test('mandate length follows the GenLayer Unicode character limits', () => {
  const astral = '🧪';
  expect(() => parsePolicy({ ...input, mandate: astral.repeat(4) }, now)).toThrow();
  expect(() => parsePolicy({ ...input, mandate: '\u0085'.repeat(2) + 'data' + '\u001f'.repeat(2) }, now)).toThrow();
  expect(parsePolicy({ ...input, mandate: '\u0085' + astral.repeat(8) + '\u001f' }, now).mandate).toBe(astral.repeat(8));
  expect(parsePolicy({ ...input, mandate: astral.repeat(4000) }, now).mandate).toBe(astral.repeat(4000));
  expect(() => parsePolicy({ ...input, mandate: astral.repeat(4001) }, now)).toThrow();
});

test('an agent cannot reserve a payment above the remaining Stellar daily budget', () => {
  const snapshot = { owner: merchant, executor: merchant, token: USDC_CONTRACT, policy: parsePolicy(input, now),
    policyVersion: 1, active: true, paused: false, week: 2972, day: 20803,
    dailySpent: '20000000', weeklySpent: '20000000', totalSpent: '20000000', balance: '30000000' };
  expect(() => assertLimits(USDC_CONTRACT, snapshot, merchant, '10000000', [])).not.toThrow();
  expect(() => assertLimits(USDC_CONTRACT, snapshot, merchant, '10000001', [])).toThrow('daily budget');
});
