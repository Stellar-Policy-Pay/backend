import { StrKey } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { buildSuiBurnTransaction, buildSuiMintTransaction, createCctpRelayer, prepareDeposit, prepareDestinationMint, prepareWithdrawal, type SuiTransactionBuilder } from '../src/bridge/index.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 6));
const callTargets: string[] = [];
const builder = (): SuiTransactionBuilder<string> => ({
  setSender: () => undefined,
  object: id => id,
  withdrawal: ({ type, amount }) => `${type}:${amount}`,
  pure: { address: value => value, u32: String, u256: String, vector: (_, value) => Buffer.from(value).toString('hex') },
  moveCall({ target }) {
    callTargets.push(target.split('::').slice(1).join('::'));
    return ['result-a', 'result-b'];
  },
});

test('builds the native Sui redeem, burn, handler and complete-burn calls in one transaction', () => {
  const prepared = prepareDeposit({ sourceDomain: 8, sourceAddress: '0x123', vaultAddress: vault, amountUnits: '1000', maxFeeUnits: '0' });
  if (prepared.family !== 'sui') throw new Error('expected Sui');
  callTargets.length = 0;
  buildSuiBurnTransaction(builder(), prepared.burn);
  expect(callTargets).toEqual(['coin::redeem_funds', 'deposit_for_burn::deposit_for_burn', 'handler::burn', 'deposit_for_burn::complete_burn']);
});

test('builds the native receive and completes Sui mint while keeping the unavailable route disabled', () => {
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 8, recipient: '0x123', amountUnits: '1000', maxFeeUnits: '0' });
  const prepared = prepareDestinationMint({ intent, nonce: `0x${'10'.repeat(32)}`, message: `0x${'09'.repeat(376)}`,
    attestation: `0x${'04'.repeat(65)}`, feeUnits: '0', netAmountUnits: '1000' });
  if (prepared.family !== 'sui') throw new Error('expected Sui');
  callTargets.length = 0;
  buildSuiMintTransaction(builder(), prepared);
  expect(callTargets).toEqual(['receive_message::receive_message', 'handle_receive_message::prepare_mint', 'handler::mint', 'handle_receive_message::complete_mint']);
  const relayer = createCctpRelayer({}, { handlers: new Map([[8, {
    async submitMint() { throw new Error('unexpected submission'); },
    async reconcileMint() { throw new Error('unexpected reconciliation'); },
  }]]) });
  expect(relayer.supports(8)).toBe(false);
});
