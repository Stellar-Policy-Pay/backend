import { describe, expect, it, vi } from 'vitest';
import { starknetMint } from '../src/bridge/calls.js';
import { requireCctpRoute } from '../src/bridge/registry.js';
import { createStarknetMintHandler, type StarknetMintReceipt, type StarknetMintTransport } from '../src/bridge/starknet-relay.js';
import type { CctpPreparedMint } from '../src/bridge/types.js';

const route = requireCctpRoute(25);
const chainId = '0x534e5f5345504f4c4941';
const accountAddress = '0x12';
const recipient = '0x34';
const receiveMessageSelector = '0x1393a4f3bb1f09f5dfb8bb3553b247a31fef369ac2eb0c5df64a0c808244965';
const messageReceivedSelector = '0xa8793c3bfdcf74265e9e62f16893b1581b97655dfb7b78b75ff6543167cfff';
const mintAndWithdrawSelector = '0x2dc261d291ce25f6904f36a80576ecb181e55a55d2735b3a540f4775b62568a';
const transferSelector = '0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9';
const settings = { rpcUrl: 'https://starknet.invalid', accountAddress, privateKey: '0x45' as const };
const nonce = `0x${'73'.repeat(32)}` as const;
const sender = `0x${'46'.repeat(32)}` as const;
const amount = 9990n;
const messageBytes = Buffer.alloc(148 + 228);
messageBytes.writeUInt32BE(2000, 144);
messageBytes.fill(0x31, 148, 148 + 30);
messageBytes.writeBigUInt64BE(10n, 148 + 164 + 24);
const message = `0x${messageBytes.toString('hex')}` as const;
const attestation = `0x${'01'.repeat(65)}` as const;
const body = messageBytes.subarray(148);

const expected: Extract<CctpPreparedMint, { family: 'starknet' }> = {
  family: 'starknet', domain: 25, sourceDomain: 27, expectedSender: sender, nonce, message, attestation,
  token: route.usdc, tokenMessenger: route.tokenMessenger, messageTransmitter: route.messageTransmitter,
  expectedRecipient: recipient, expectedRecipientBytes32: `0x${recipient.slice(2).padStart(64, '0')}`, expectedAmountUnits: String(amount),
  mint: starknetMint(route.messageTransmitter, { message, attestation }),
};

const hex = (value: bigint | number | string) => '0x' + BigInt(value).toString(16);
function words(value: bigint | string) {
  const number = BigInt(value);
  return [hex(number & ((1n << 128n) - 1n)), hex(number >> 128n)];
}
function starknetBytes(bytes: Buffer) {
  const chunks = Array.from({ length: Math.floor(bytes.length / 31) }, (_, index) => '0x' + bytes.subarray(index * 31, (index + 1) * 31).toString('hex'));
  const tail = bytes.subarray(chunks.length * 31);
  return [hex(chunks.length), ...chunks, '0x' + (tail.toString('hex') || '0'), hex(tail.length)];
}

const calldata = ['0x1', route.messageTransmitter, receiveMessageSelector, hex(expected.mint.calldata.length), ...expected.mint.calldata];
const limits = { max_amount: '0x1', max_price_per_unit: '0x2' };
// Invoke hash and signature computed with Starknet SDK 10.8.0.
const transactionHash = '0x590fcf73e3251ceb97b45a272298af545757cd48f5d60ab2ebfd5e4b1c5322a';
const signature = ['0x663eba8ed6ff3cb87962de83511dd42d101918147432ad17362d978968d4da', '0x18547d49c809020e67768c2923d84900cb5818fe2d05b1e07e3355900e97146'];
const rpcSigned = { type: 'INVOKE', version: '0x3', sender_address: accountAddress, calldata, nonce: '0x55', signature,
  resource_bounds: { l1_gas: limits, l2_gas: limits, l1_data_gas: limits },
  tip: '0x0', fee_data_availability_mode: 'L1', nonce_data_availability_mode: 'L1', paymaster_data: [], account_deployment_data: [] };

function receipt(caller = accountAddress, receiptHash = transactionHash) {
  const result: StarknetMintReceipt = { type: 'INVOKE', transaction_hash: receiptHash, block_number: 12345,
    finality_status: 'ACCEPTED_ON_L2', execution_status: 'SUCCEEDED', events: [
      { from_address: route.usdc, keys: [transferSelector, '0x0', recipient], data: words(amount) },
      { from_address: route.tokenMessenger, keys: [mintAndWithdrawSelector, recipient, route.usdc],
        data: [...words(amount), ...words(10n)] },
      { from_address: route.messageTransmitter, keys: [messageReceivedSelector, caller, ...words(nonce), hex(2000)],
        data: [hex(27), ...words(sender), ...starknetBytes(body)] },
    ] };
  return result;
}

function fixture() {
  const transport = { getChainId: vi.fn(async () => chainId), signInvoke: vi.fn(async () => rpcSigned),
    verifySignedInvoke: vi.fn<StarknetMintTransport['verifySignedInvoke']>().mockResolvedValue(transactionHash),
    findMintHashes: vi.fn<NonNullable<StarknetMintTransport['findMintHashes']>>().mockResolvedValue(undefined),
    getFinalizedNonce: vi.fn(async () => '0x55'),
    broadcastInvoke: vi.fn(async () => transactionHash), getReceipt: vi.fn<StarknetMintTransport['getReceipt']>().mockResolvedValue(receipt()) };
  return { transport, relay: createStarknetMintHandler(settings, transport) };
}

describe('Starknet CCTP destination relay', () => {
  it('prepares the deterministic sponsored invocation before broadcasting and reuses the identical saved bytes', async () => {
    const { relay, transport } = fixture();
    const journal = await relay.prepareMint!(expected);
    expect(BigInt(journal!.transactionHash)).toBe(BigInt(transactionHash));
    expect(journal?.signedTransaction).toBeTruthy();
    expect(transport.signInvoke).toHaveBeenCalledWith(expected.mint);
    expect(transport.broadcastInvoke).not.toHaveBeenCalled();
    expect(await relay.broadcastMint!(expected, journal!)).toMatchObject({ broadcastStatus: 'submitted' });
    expect(await relay.broadcastMint!(expected, journal!)).toMatchObject({ broadcastStatus: 'submitted' });
    expect(transport.broadcastInvoke.mock.calls).toHaveLength(2);
    expect(transport.broadcastInvoke.mock.calls[0]).toEqual(transport.broadcastInvoke.mock.calls[1]);
    const unsupported = { ...journal!, signedTransaction: JSON.stringify({ ...rpcSigned, sender_address: '0x99' }) };
    await expect(relay.broadcastMint!(expected, unsupported)).rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    const changedCalldata = { ...rpcSigned, calldata: calldata.concat('0x0') };
    await expect(relay.broadcastMint!(expected, { ...journal!, signedTransaction: JSON.stringify(changedCalldata) }))
      .rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    await expect(relay.broadcastMint!(expected, { ...journal!, signedTransaction: '{' })).rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    transport.verifySignedInvoke.mockResolvedValueOnce(undefined);
    await expect(relay.broadcastMint!(expected, journal!)).rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    await expect(relay.broadcastMint!(expected, { ...journal!, transactionHash: '0x99' })).rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    expect(transport.broadcastInvoke).toHaveBeenCalledTimes(2);
  });

  it('requires the same CCTP nonce, message body and official net USDC mint', async () => {
    const { relay, transport } = fixture();
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'confirmed', ledger: 12345 });
    for (const events of [
      receipt().events.slice(0, 1),
      receipt().events.map((event, index) => index === 2 ? { ...event, data: [event.data[0]!, ...event.data.slice(1, -1), '0xff'] } : event),
      receipt().events.map((event, index) => index === 1 ? { ...event, keys: event.keys.slice(0, 2).concat(accountAddress) } : event),
      receipt().events.map((event, index) => index === 2 ? { ...event, keys: [event.keys[0]!, accountAddress, '0x1', '0x2', event.keys[4]!] } : event),
      receipt().events.map((event, index) => index === 2 ? { ...event, keys: [...event.keys.slice(0, -1), hex(2001)] } : event),
      receipt().events.map((event, index) => index === 1 ? { ...event, data: [...words(amount + 10n), ...words(10n)] } : event),
      receipt('0x92').events,
    ]) {
      transport.getReceipt.mockResolvedValueOnce({ ...receipt(), events });
      expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'verification_failed' });
    }
  });

  it('pairs each receive and mint by emission order in a batch', async () => {
    const { relay, transport } = fixture();
    const [transfer, minted, received] = receipt().events;
    const otherMint = { ...minted!, data: [...words(amount + 1n), ...words(10n)] };
    const otherReceipt = { ...received!, keys: [messageReceivedSelector, accountAddress, ...words(1n), hex(2000)] };
    transport.getReceipt.mockResolvedValueOnce({ ...receipt(), events: [transfer!, minted!, otherReceipt, otherMint, received!] });
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'verification_failed' });
    transport.getReceipt.mockResolvedValueOnce({ ...receipt(), events: [transfer!, minted!, received!, otherMint, otherReceipt] });
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'confirmed' });
  });

  it('treats a transport interruption as unknown and validates the network and fee ceiling', async () => {
    const { relay, transport } = fixture();
    transport.broadcastInvoke.mockRejectedValueOnce(new Error('transport interrupted'));
    expect(await relay.submitMint(expected)).toMatchObject({ broadcastStatus: 'unknown' });
    transport.getReceipt.mockResolvedValueOnce(undefined);
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'pending' });
    transport.getChainId.mockResolvedValueOnce('0x534e5f4d41494e');
    await expect(relay.prepareMint!(expected)).rejects.toMatchObject({ code: 'CCTP_WRONG_NETWORK' });
    const limited = createStarknetMintHandler({ ...settings, maxFeeFri: '5' }, transport);
    await expect(limited.prepareMint!(expected)).rejects.toMatchObject({ code: 'CCTP_SPONSOR_FEE_LIMIT' });
  });

  it('waits for accepted blocks and distinguishes reverts from invalid receipt evidence', async () => {
    const { relay, transport } = fixture();
    transport.getReceipt.mockResolvedValueOnce({ ...receipt(), finality_status: 'PRE_CONFIRMED', block_number: undefined });
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'pending' });
    transport.getReceipt.mockResolvedValueOnce({ ...receipt(), execution_status: 'REVERTED' });
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'failed', ledger: 12345 });
    transport.getReceipt.mockResolvedValueOnce({ ...receipt(), block_number: undefined });
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'verification_failed' });
    transport.getReceipt.mockResolvedValueOnce(receipt(accountAddress, '0x99'));
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'verification_failed' });
  });

  it('recovers a permissionless mint only when the consumed nonce and mint receipt match', async () => {
    const { relay, transport } = fixture();
    transport.findMintHashes.mockResolvedValue(['0x99']);
    transport.getReceipt.mockResolvedValue(receipt('0x92', '0x99'));
    const recovered = await relay.submitMint(expected);
    expect(recovered.broadcastStatus).toBe('submitted');
    expect(recovered.signedTransaction).toBeUndefined();
    expect(BigInt(recovered.transactionHash)).toBe(0x99n);
    expect(await relay.reconcileMint(expected, recovered.transactionHash, recovered)).toMatchObject({ status: 'confirmed', ledger: 12345 });
    expect(transport.signInvoke).not.toHaveBeenCalled();
    expect(transport.broadcastInvoke).not.toHaveBeenCalled();
    transport.getReceipt.mockResolvedValueOnce(undefined);
    expect(await relay.reconcileMint(expected, transactionHash)).toMatchObject({ status: 'confirmed', transactionHash: recovered.transactionHash });
    transport.findMintHashes.mockResolvedValueOnce([]);
    await expect(relay.prepareMint!(expected)).rejects.toMatchObject({ code: 'CCTP_STARKNET_NONCE_USED' });
  });

  it('releases a missing invoke only after the final signer nonce advances and the CCTP nonce is unused', async () => {
    const { relay, transport } = fixture();
    const journal = (await relay.prepareMint!(expected))!;
    transport.getReceipt.mockResolvedValue(undefined);
    await expect(relay.reconcileMint(expected, journal.transactionHash, journal)).resolves.toMatchObject({ status: 'pending' });
    transport.getFinalizedNonce.mockResolvedValue('0x56');
    transport.findMintHashes.mockResolvedValueOnce([]);
    await expect(relay.reconcileMint(expected, journal.transactionHash, journal)).rejects.toMatchObject({ code: 'CCTP_STARKNET_NONCE_USED' });
    await expect(relay.reconcileMint(expected, journal.transactionHash, journal)).resolves.toMatchObject({ status: 'failed' });
  });
});

const sdkPackage = 'starknet';
const sdkInstalled = await import(sdkPackage).then(() => true, () => false);

describe('Starknet Sepolia RPC adapter', () => {
  it.skipIf(sdkInstalled)('reports that the SDK is unavailable before contacting the RPC', async () => {
    const fetcher = vi.fn();
    vi.stubGlobal('fetch', fetcher);
    try {
      const relay = createStarknetMintHandler(settings);
      await expect(relay.prepareMint!(expected)).rejects.toMatchObject({ code: 'CCTP_STARKNET_SDK_UNAVAILABLE' });
      expect(fetcher).not.toHaveBeenCalled();
    } finally { vi.unstubAllGlobals(); }
  });

  it.skipIf(!sdkInstalled)('signs a Cairo 1 invoke and retries the saved bytes through the SDK', async () => {
    let mintHash: string | undefined;
    let mintCaller = accountAddress;
    let finalNonce = '0x55';
    const invocations: unknown[] = [];
    const fee = { l1_gas_consumed: '0x1', l1_gas_price: '0x2', l2_gas_consumed: '0x1', l2_gas_price: '0x2',
      l1_data_gas_consumed: '0x1', l1_data_gas_price: '0x2', overall_fee: '0x6', unit: 'FRI' };
    const fetcher = vi.fn(async (url: string, init: RequestInit) => {
      expect(new URL(url).origin).toBe(settings.rpcUrl);
      const { id, method, params } = JSON.parse(String(init.body));
      const response = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
      switch (method) {
        case 'starknet_specVersion': return response('0.10.4');
        case 'starknet_chainId': return response(chainId);
        case 'starknet_getNonce': return response(params.block_id === 'l1_accepted' ? finalNonce : '0x55');
        case 'starknet_estimateFee': return response([fee]);
        case 'starknet_call':
          expect(params.request.entry_point_selector).toBe('0x2169704a12e46dc0d073597da914bd11abd2f553deb61344f5b569399285b5e');
          expect(params.request.calldata).toEqual(words(nonce));
          return response([mintHash ? '0x1' : '0x0']);
        case 'starknet_addInvokeTransaction':
          invocations.push(params.invoke_transaction);
          return response({ transaction_hash: mintHash });
        case 'starknet_getTransactionReceipt':
          if (mintHash) return response(receipt(mintCaller, mintHash));
          return Response.json({ jsonrpc: '2.0', id, error: { code: 29, message: 'Transaction hash not found' } });
        case 'starknet_getEvents':
          expect(params.filter.keys).toEqual([[messageReceivedSelector], [], ...words(nonce).map(word => [word])]);
          return response({ events: [{ transaction_hash: mintHash }] });
        default: throw new Error(`Unexpected RPC method ${method}`);
      }
    });
    vi.stubGlobal('fetch', fetcher);
    try {
      const relay = createStarknetMintHandler(settings);
      const journal = (await relay.prepareMint!(expected))!;
      const signed = JSON.parse(journal.signedTransaction!);
      expect(signed.calldata.map(BigInt)).toEqual(calldata.map(BigInt));
      expect(signed.signature).toHaveLength(2);
      expect(invocations).toHaveLength(0);
      expect(await relay.reconcileMint(expected, journal.transactionHash)).toMatchObject({ status: 'pending' });
      expect(await relay.reconcileMint(expected, journal.transactionHash, journal)).toMatchObject({ status: 'pending' });
      finalNonce = '0x56';
      expect(await relay.reconcileMint(expected, journal.transactionHash, journal)).toMatchObject({ status: 'failed' });
      await expect(relay.broadcastMint!(expected, { ...journal, signedTransaction: JSON.stringify({ ...signed, signature: ['0x1', '0x2'] }) }))
        .rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
      mintHash = journal.transactionHash;
      expect(await relay.broadcastMint!(expected, journal)).toMatchObject({ broadcastStatus: 'submitted' });
      expect(await relay.broadcastMint!(expected, journal)).toMatchObject({ broadcastStatus: 'submitted' });
      expect(invocations).toEqual([signed, signed]);
      expect(await relay.reconcileMint(expected, mintHash)).toMatchObject({ status: 'confirmed' });
      mintCaller = '0x78';
      const recovered = await relay.prepareMint!(expected);
      expect(recovered?.signedTransaction).toBeUndefined();
      expect(await relay.reconcileMint(expected, mintHash, recovered)).toMatchObject({ status: 'confirmed' });
    } finally { vi.unstubAllGlobals(); }
  });
});
