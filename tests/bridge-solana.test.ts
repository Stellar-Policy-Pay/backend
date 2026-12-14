import { StrKey } from '@stellar/stellar-sdk';
import { expect, test, vi } from 'vitest';
import { buildSolanaBurnInstruction, buildSolanaMintInstruction, createCctpRelayer, prepareDeposit, prepareDestinationMint,
  prepareWithdrawal, verifiesSolanaMint, type SolanaMintReceipt } from '../src/bridge/index.js';
import { createSolanaRpcTransport } from '../src/bridge/solana-rpc.js';
import { SOLANA_TOKEN_PROGRAM } from '../src/bridge/solana.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 11));
const wallet = '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU';
const feePayer = 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC';
const eventAccount = 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe';

test('builds a Solana native CCTP burn instruction with independent owner and rent payer', async () => {
  const deposit = prepareDeposit({ sourceDomain: 5, sourceAddress: wallet, vaultAddress: vault, amountUnits: '250000', maxFeeUnits: '0' });
  if (deposit.family !== 'solana') throw new Error('expected Solana');
  const derive = vi.fn(async (_program: string, _seeds: readonly Uint8Array[]) => wallet);
  const instruction = await buildSolanaBurnInstruction(deposit.burn, { feePayer, eventAccount, derive });
  expect(instruction.programAddress).toBe(deposit.burn.programAddress);
  expect(instruction.data).toEqual(Buffer.from(deposit.burn.data.slice(2), 'hex'));
  expect(instruction.accounts).toHaveLength(20);
  expect(instruction.accounts.slice(0, 2)).toEqual([{ address: wallet, role: 2 }, { address: feePayer, role: 3 }]);
  expect(instruction.accounts[11]).toEqual({ address: eventAccount, role: 3 });
  expect(derive.mock.calls.some(([, [first, second]]) => Buffer.from(first!).toString() === 'remote_token_messenger' && Buffer.from(second!).toString() === '27')).toBe(true);
});

test('binds the Solana receive instruction to the attested nonce and confirmed USDC token account', async () => {
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 5, recipient: wallet, amountUnits: '250000', maxFeeUnits: '0' });
  const nonce = `0x${'10'.repeat(32)}` as const;
  const mint = prepareDestinationMint({ intent, nonce, message: `0x${'99'.repeat(376)}`, attestation: `0x${'32'.repeat(65)}`, feeUnits: '0', netAmountUnits: '250000' });
  if (mint.family !== 'solana') throw new Error('expected Solana');
  const derive = vi.fn(async (_program: string, _seeds: readonly Uint8Array[]) => wallet);
  const invalid = { feePayer, feeRecipient: eventAccount, derive, destinationTokenMint: feePayer };
  await expect(buildSolanaMintInstruction(mint, invalid)).rejects.toMatchObject({ code: 'CCTP_INVALID_SOLANA_TOKEN_ACCOUNT' });
  const instruction = await buildSolanaMintInstruction(mint, { ...invalid, destinationTokenMint: mint.token });
  expect(instruction.programAddress).toBe(mint.messageTransmitter);
  expect(instruction.accounts).toHaveLength(20);
  expect(instruction.accounts[15]).toEqual({ address: wallet, role: 1 });
  expect(derive.mock.calls.some(([, [first, second]]) => Buffer.from(first!).toString() === 'used_nonce' && Buffer.from(second!).toString('hex') === nonce.slice(2))).toBe(true);
});

function base58(hex: string) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let value = BigInt(hex);
  let result = '';
  while (value > 0n) {
    result = alphabet[Number(value % 58n)] + result;
    value /= 58n;
  }
  return '1'.repeat((/^0x(?:00)*/.exec(hex)![0].length - 2) / 2) + result;
}

test('requires the exact successful Circle instruction and official USDC balance delta on Solana', () => {
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 5, recipient: eventAccount, amountUnits: '250000', maxFeeUnits: '0' });
  const prepared = prepareDestinationMint({ intent, nonce: `0x${'10'.repeat(32)}`, message: `0x${'99'.repeat(376)}`,
    attestation: `0x${'32'.repeat(65)}`, feeUnits: '0', netAmountUnits: '250000' });
  if (prepared.family !== 'solana') throw new Error('expected Solana');
  const data = base58(prepared.mint.data);
  const receipt = {
    transaction: { message: { accountKeys: [prepared.programAddress, eventAccount], instructions: [{ programIdIndex: 0, data }] } },
    meta: { err: null, preTokenBalances: [{ accountIndex: 1, mint: prepared.token, uiTokenAmount: { amount: '1000', decimals: 6 } }],
      postTokenBalances: [{ accountIndex: 1, mint: prepared.token, uiTokenAmount: { amount: '251000', decimals: 6 } }] },
  };
  expect(verifiesSolanaMint(prepared, receipt)).toBe(true);
  expect(verifiesSolanaMint({ ...prepared, expectedAmountUnits: '250001' }, receipt)).toBe(false);
  expect(verifiesSolanaMint(prepared, { ...receipt, meta: { ...receipt.meta, err: { Err: 'reverted' } } })).toBe(false);
  expect(verifiesSolanaMint(prepared, { ...receipt, transaction: { message: { ...receipt.transaction.message,
    instructions: [{ programIdIndex: 1, data }] } } })).toBe(false);
});

test('journals the Devnet mint, validates replay, and accepts its finalized USDC receipt', async () => {
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 5, recipient: eventAccount, amountUnits: '250000', maxFeeUnits: '0' });
  const mint = prepareDestinationMint({ intent, nonce: `0x${'10'.repeat(32)}`, message: `0x${'99'.repeat(376)}`,
    attestation: `0x${'32'.repeat(65)}`, feeUnits: '0', netAmountUnits: '250000' });
  if (mint.family !== 'solana') throw new Error('expected Solana');
  const settings = { rpcUrl: 'http://127.0.0.1:8899', secret: `0x${'09'.repeat(32)}`, feeRecipient: feePayer };
  const calls: string[] = [];
  const broadcasts: string[] = [];
  let blockHeight = 95;
  let recipientExists = false;
  let receipt: SolanaMintReceipt | null = null;
  let onBlockHeight: (() => void) | undefined;
  const fetcher: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    calls.push(method);
    function respond(result: unknown) { return Response.json({ jsonrpc: '2.0', id, result }); }
    switch (method) {
      case 'getGenesisHash': return respond('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG');
      case 'getAccountInfo': {
        expect(params[0]).toBe(eventAccount);
        return respond({ value: recipientExists ? { owner: SOLANA_TOKEN_PROGRAM,
          data: { parsed: { type: 'account', info: { mint: mint.token, state: 'initialized' } } } } : null });
      }
      case 'getLatestBlockhash': return respond({ value: { blockhash: feePayer, lastValidBlockHeight: 100 } });
      case 'getBlockHeight': onBlockHeight?.(); return respond(blockHeight);
      case 'getTransaction': return respond(receipt);
      case 'sendTransaction': {
        broadcasts.push(params[0]);
        const signature = Buffer.from(params[0], 'base64').subarray(1, 65).toString('hex');
        return respond(base58(`0x${signature}`));
      }
      default: throw new Error(`Unexpected Devnet RPC ${method}`);
    }
  };
  const solana = createSolanaRpcTransport(settings, fetcher);
  const relayer = createCctpRelayer({ solana: settings }, { solana });
  await expect(relayer.prepareMint!(mint)).rejects.toMatchObject({ code: 'CCTP_INVALID_SOLANA_TOKEN_ACCOUNT', status: 503 });
  recipientExists = true;
  await expect(relayer.validateWithdrawalRecipient!(5, eventAccount)).resolves.toBeUndefined();
  const saved = (await relayer.prepareMint!(mint))!;
  expect(saved.lastValidBlockHeight).toBe(100);
  await expect(relayer.broadcastMint!(mint, { ...saved, transactionHash: base58(`0x${'18'.repeat(64)}`) }))
    .rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
  const unrelated = await solana.signMint({ programAddress: mint.programAddress, accounts: [], data: Uint8Array.of(1) });
  await expect(relayer.broadcastMint!(mint, unrelated)).rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
  expect(calls).not.toContain('sendTransaction');
  const reconcile = () => relayer.reconcileMint(mint, saved.transactionHash, saved);
  await expect(reconcile()).resolves.toMatchObject({ status: 'pending' });
  await expect(relayer.broadcastMint!(mint, saved)).resolves.toMatchObject({ broadcastStatus: 'submitted' });
  await expect(relayer.submitMint(mint)).resolves.toMatchObject({ broadcastStatus: 'submitted' });
  expect(broadcasts).toEqual([saved.signedTransaction, saved.signedTransaction]);
  receipt = { slot: 190, transaction: { signatures: [saved.transactionHash], message: {
    accountKeys: [mint.programAddress], instructions: [],
  } }, meta: { err: null, loadedAddresses: { writable: [eventAccount], readonly: [] },
    innerInstructions: [{ instructions: [{ programIdIndex: 0, data: base58(mint.mint.data) }] }],
    preTokenBalances: [{ accountIndex: 1, mint: mint.token, uiTokenAmount: { amount: '1000', decimals: 6 } }],
    postTokenBalances: [{ accountIndex: 1, mint: mint.token, uiTokenAmount: { amount: '251000', decimals: 6 } }] } };
  await expect(reconcile()).resolves.toMatchObject({ status: 'confirmed', ledger: 190 });
  const finalized = receipt;
  receipt = null;
  blockHeight = 101;
  onBlockHeight = () => { receipt = finalized; };
  await expect(reconcile()).resolves.toMatchObject({ status: 'confirmed', ledger: 190 });
  onBlockHeight = undefined;
  receipt = null;
  await expect(reconcile()).resolves.toMatchObject({ status: 'failed' });
});
