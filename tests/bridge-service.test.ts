import { StrKey } from '@stellar/stellar-sdk';
import { expect, test, vi } from 'vitest';
import { BridgeTransfers } from '../src/bridge-service.js';
import { createCctpRelayer } from '../src/bridge/index.js';
import { createSolanaRpcTransport } from '../src/bridge/solana-rpc.js';
import { SOLANA_TOKEN_PROGRAM } from '../src/bridge/solana.js';
import { MemoryStore } from '../src/store.js';
import { parsePolicy, USDC_CONTRACT } from '../src/domain.js';
import type { CctpIntent, CctpIrisClient, CctpIrisMessage, CctpRelayer } from '../src/bridge/index.js';
import { OwnerOperations } from '../src/owner.js';
import type { OwnerChain } from '../src/stellar-port.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const owner = StrKey.encodeContract(Buffer.alloc(32, 3));
const sourceAddress = '0x1234567890123456789012345678901234567890';
const hash = `0x${'12'.repeat(32)}`;
const request = { direction: 'deposit', domain: 6, amount: '1.25', sourceAddress, idempotencyKey: 'base-deposit' };
const start = Date.parse('2026-12-16T10:00:00Z');
const quoteStandard: CctpIrisClient['quoteStandard'] = async (sourceDomain, destinationDomain, amountUnits) => ({
  sourceDomain, destinationDomain, amountUnits, maxFeeUnits: '0', netAmountUnits: amountUnits,
  minimumFeeBps: 0, finalityThreshold: 2000,
});

function fundedVault() {
  const policy = parsePolicy({ mandate: 'Pay approved merchants.', daily: '2', perPayment: '1', weekly: '3', lifetime: '4',
    validUntil: '2026-12-30T00:00:00Z', recipients: [owner] }, start);
  return new MemoryStore({ vaults: [{ id: vault, name: 'Demo vault', owner, policy, policyVersion: 1 }] });
}

function message(intent: CctpIntent): CctpIrisMessage {
  const hook = Buffer.from(intent.hookData.slice(2), 'hex');
  const wire = Buffer.alloc(376 + hook.length);
  wire.writeUInt32BE(1, 0);
  wire.writeUInt32BE(intent.sourceDomain, 4);
  wire.writeUInt32BE(intent.destinationDomain, 8);
  wire.fill(0x42, 12, 44);
  for (const [offset, hex] of [[44, intent.sender], [76, intent.recipient], [108, intent.destinationCaller],
    [152, intent.burnToken], [184, intent.mintRecipient], [248, intent.messageSender]] as const)
    Buffer.from(hex.slice(2), 'hex').copy(wire, offset);
  wire.writeUInt32BE(2000, 140);
  wire.writeUInt32BE(2000, 144);
  wire.writeUInt32BE(1, 148);
  wire.writeBigUInt64BE(BigInt(intent.amountUnits), 240);
  hook.copy(wire, 376);
  return { status: 'complete', cctpVersion: 2, message: `0x${wire.toString('hex')}`, attestation: `0x${'33'.repeat(65)}` };
}

test('a saved deposit resumes one burn and waits for a verified destination receipt', async () => {
  let now = start;
  let irisMessage: CctpIrisMessage | undefined;
  let submits = 0;
  const store = fundedVault();
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['6-27']), now: () => now,
    iris: {
      quoteStandard,
      async getMessages() { return irisMessage ? [irisMessage] : []; },
    },
    relayer: {
      supports: domain => domain === 27,
      async submitMint() { throw new Error('A configured relayer persists a journal before broadcast.'); },
      async prepareMint() { return { transactionHash: '99'.repeat(32), signedTransaction: 'saved-envelope' }; },
      async broadcastMint(_prepared, journal) {
        expect((await store.read()).bridgeTransfers?.[0]?.mintSubmission).toMatchObject({ signedTransaction: 'saved-envelope' });
        submits++;
        return { ...journal, broadcastStatus: submits === 1 ? 'unknown' : 'submitted' };
      },
      async reconcileMint(_prepared, transactionHash) { return { status: submits < 2 ? 'pending' : 'confirmed', transactionHash }; },
    },
  });
  const transfer = await bridge.create(owner, vault, request);
  expect(transfer).toMatchObject({ status: 'awaiting_signature', quote: { netAmountUnits: '1250000' } });
  expect((await bridge.create(owner, vault, request)).id).toBe(transfer.id);
  await expect(bridge.create(owner, vault, { ...request, amount: '2' })).rejects.toMatchObject({ code: 'IDEMPOTENCY_CONFLICT' });
  await expect(bridge.get('someone-else', vault, transfer.id)).rejects.toMatchObject({ status: 404 });
  await bridge.submit(owner, vault, transfer.id, { sourceTransactionHash: hash });
  await bridge.runPending();
  expect((await bridge.get(owner, vault, transfer.id)).status).toBe('awaiting_attestation');
  irisMessage = message(transfer.deposit!.intent);
  now += 10_000;
  await Promise.all([bridge.runPending(), bridge.runPending()]);
  expect((await bridge.get(owner, vault, transfer.id)).status).toBe('minting');
  expect(submits).toBe(0);
  await bridge.runPending();
  expect(submits).toBe(0);
  await bridge.runPending();
  now += 10_000;
  await bridge.runPending();
  now += 10_000;
  await bridge.runPending();
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject({ status: 'complete', destinationTransactionHash: '99'.repeat(32) });
  expect(submits).toBe(2);
});

test('a pending source attestation leaves room for another deposit on each scheduled wake', async () => {
  let now = start;
  const nextHash = `0x${'13'.repeat(32)}`;
  const getMessages = vi.fn<CctpIrisClient['getMessages']>().mockResolvedValue([]);
  const bridge = new BridgeTransfers(fundedVault(), {
    ready: new Set(['6-27']), now: () => now, iris: { quoteStandard, getMessages },
    relayer: { supports: () => true, submitMint: vi.fn<CctpRelayer['submitMint']>(), reconcileMint: vi.fn<CctpRelayer['reconcileMint']>() },
  });
  const first = await bridge.create(owner, vault, request);
  const second = await bridge.create(owner, vault, { ...request, idempotencyKey: 'next-deposit' });
  getMessages.mockImplementation(async (_domain, sourceHash) => sourceHash === nextHash ? [message(second.deposit!.intent)] : []);
  await bridge.submit(owner, vault, first.id, { sourceTransactionHash: hash });
  await bridge.submit(owner, vault, second.id, { sourceTransactionHash: nextHash });
  await bridge.runPending();
  now += 9000;
  await bridge.runPending();
  expect(await bridge.get(owner, vault, second.id)).toMatchObject({ status: 'minting' });
});

test('overlapping quotes with one idempotency key save one transfer', async () => {
  let quotes = 0;
  let quoted!: () => void;
  const ready = new Promise<void>(resolve => { quoted = resolve; });
  const bridge = new BridgeTransfers(fundedVault(), {
    ready: new Set(['6-27']), now: () => start,
    iris: {
      async quoteStandard(...input) {
        if (++quotes === 2) quoted();
        await ready;
        return quoteStandard(...input);
      },
      getMessages: vi.fn<CctpIrisClient['getMessages']>(),
    },
    relayer: { supports: () => true, submitMint: vi.fn<CctpRelayer['submitMint']>(), reconcileMint: vi.fn<CctpRelayer['reconcileMint']>() },
  });
  const [first, second] = await Promise.all([bridge.create(owner, vault, request), bridge.create(owner, vault, request)]);
  expect(first).toEqual(second);
  expect(await bridge.list(owner, vault)).toEqual([first]);
});

test('an expired unsigned withdrawal requires a fresh quote even while its owner authorization is retained', async () => {
  let now = start;
  const store = fundedVault();
  const maxTime = start / 1000 + 180;
  const stellar = {
    async snapshot() { return { ...(await store.read()).vaults[0]!, token: USDC_CONTRACT }; },
    prepareOwner: vi.fn().mockResolvedValue({ hash: '55'.repeat(32), xdr: 'burn', authEntry: 'unsigned-auth', vaultId: vault,
      maxTime, preparedLedger: 1 }),
  };
  const owners = new OwnerOperations(store, stellar as unknown as OwnerChain, () => now);
  const bridge = new BridgeTransfers(store, {
    owners, ready: new Set(['27-6']), now: () => now, iris: { quoteStandard, getMessages: vi.fn() },
    relayer: { supports: () => true, submitMint: vi.fn(), reconcileMint: vi.fn() },
  });
  const input = { direction: 'withdraw', domain: 6, recipient: sourceAddress, amount: '1', idempotencyKey: 'withdrawal' };
  const transfer = await bridge.create(owner, vault, input);
  expect(transfer).toMatchObject({ status: 'awaiting_signature', ownerOperation: { authEntry: 'unsigned-auth' } });
  now = maxTime * 1000;
  await expect(bridge.create(owner, vault, input)).rejects.toMatchObject({ status: 409, code: 'CCTP_QUOTE_EXPIRED' });
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject({ status: 'failed', error: 'CCTP_QUOTE_EXPIRED', ownerOperation: undefined });
  expect(await bridge.list(owner, vault)).toEqual([await bridge.get(owner, vault, transfer.id)]);
  expect(stellar.prepareOwner).toHaveBeenCalledOnce();
});

test('a saved burn takes precedence over an expired withdrawal quote and a stale transfer read', async () => {
  let now = start;
  const store = fundedVault();
  const maxTime = start / 1000 + 180;
  const transactionHash = '55'.repeat(32);
  const stellar = {
    async snapshot() { return { ...(await store.read()).vaults[0]!, token: USDC_CONTRACT }; },
    prepareOwner: vi.fn().mockResolvedValue({ hash: transactionHash, xdr: 'burn', authEntry: 'unsigned-auth', vaultId: vault,
      maxTime, preparedLedger: 1 }),
    async signSponsoredOwner() { return { hash: transactionHash, signedXdr: 'signed-burn', maxTime, preparedLedger: 1 }; },
    async send() {},
    async inspectOwner() { return 'confirmed'; },
  };
  const owners = new OwnerOperations(store, stellar as unknown as OwnerChain, () => now);
  const bridge = new BridgeTransfers(store, {
    owners, ready: new Set(['27-6']), now: () => now, iris: { quoteStandard, getMessages: vi.fn() },
    relayer: { supports: () => true, submitMint: vi.fn(), reconcileMint: vi.fn() },
  });
  const input = { direction: 'withdraw', domain: 6, recipient: sourceAddress, amount: '1', idempotencyKey: 'withdrawal' };
  const transfer = await bridge.create(owner, vault, input);
  await owners.confirm(owner, { id: transfer.ownerOperation!.id, signedAuthEntry: 'signed-auth' });
  now = maxTime * 1000 + 1;
  const pending = { status: 'awaiting_attestation', sourceTransactionHash: transactionHash, ownerOperation: undefined };
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject(pending);
  await owners.runPending();
  const read = store.read.bind(store);
  vi.spyOn(store, 'read').mockImplementationOnce(async () => {
    const stale = await read();
    await bridge.runPending();
    return stale;
  });
  expect(await bridge.create(owner, vault, input)).toMatchObject(pending);
  expect(stellar.prepareOwner).toHaveBeenCalledOnce();
});

test('a Solana wallet address cannot be put into a prepared Stellar withdrawal as the token account', async () => {
  const recipient = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWwT4LxUsahU4Rni';
  const settings = { rpcUrl: 'http://127.0.0.1:8899', secret: `0x${'09'.repeat(32)}`, feeRecipient: recipient };
  const fetcher: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === 'getGenesisHash')
      return Response.json({ jsonrpc: '2.0', id, result: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' });
    expect(method).toBe('getAccountInfo');
    expect(params[0]).toBe(recipient);
    return Response.json({ jsonrpc: '2.0', id, result: { value: { owner: '11111111111111111111111111111111', data: ['', 'base64'] } } });
  };
  const solana = createSolanaRpcTransport(settings, fetcher);
  const store = fundedVault();
  const prepareBridge = vi.fn();
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['27-5']), now: () => start, owners: { prepareBridge } as unknown as OwnerOperations,
    iris: { quoteStandard, getMessages: vi.fn<CctpIrisClient['getMessages']>() },
    relayer: createCctpRelayer({ solana: settings }, { solana }),
  });
  await expect(bridge.create(owner, vault, { direction: 'withdraw', domain: 5, amount: '1', recipient,
    idempotencyKey: 'non-token-account' })).rejects.toMatchObject({ code: 'CCTP_INVALID_SOLANA_TOKEN_ACCOUNT', status: 409 });
  expect(prepareBridge).not.toHaveBeenCalled();
  expect(await bridge.list(owner, vault)).toEqual([]);
});

test('a frozen Solana USDC token account cannot receive a prepared withdrawal', async () => {
  const recipient = '9xQeWvG816bUx9EPjHmaT23yvVM2ZWwT4LxUsahU4Rni';
  const settings = { rpcUrl: 'http://127.0.0.1:8899', secret: `0x${'09'.repeat(32)}`, feeRecipient: recipient };
  const fetcher: typeof fetch = async (_url, init) => {
    const { id, method, params } = JSON.parse(String(init?.body));
    if (method === 'getGenesisHash')
      return Response.json({ jsonrpc: '2.0', id, result: 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG' });
    expect(method).toBe('getAccountInfo');
    expect(params).toEqual([recipient, { encoding: 'jsonParsed', commitment: 'finalized' }]);
    return Response.json({ jsonrpc: '2.0', id, result: { value: { owner: SOLANA_TOKEN_PROGRAM, data: {
      program: 'spl-token', parsed: { type: 'account', info: { mint: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU', state: 'frozen' } },
    } } } });
  };
  const solana = createSolanaRpcTransport(settings, fetcher);
  const store = fundedVault();
  const prepareBridge = vi.fn();
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['27-5']), now: () => start, owners: { prepareBridge } as unknown as OwnerOperations,
    iris: { quoteStandard, getMessages: vi.fn<CctpIrisClient['getMessages']>() },
    relayer: createCctpRelayer({ solana: settings }, { solana }),
  });
  await expect(bridge.create(owner, vault, { direction: 'withdraw', domain: 5, amount: '1', recipient,
    idempotencyKey: 'frozen-token-account' })).rejects.toMatchObject({ code: 'CCTP_INVALID_SOLANA_TOKEN_ACCOUNT', status: 409 });
  expect(prepareBridge).not.toHaveBeenCalled();
  expect(await bridge.list(owner, vault)).toEqual([]);
});

test('an attested deposit waits for a journal-capable relayer before broadcasting', async () => {
  const store = fundedVault();
  const getMessages = vi.fn<CctpIrisClient['getMessages']>();
  const submitMint = vi.fn<CctpRelayer['submitMint']>().mockResolvedValue({ transactionHash: 'aa'.repeat(32) });
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['6-27']), now: () => start, iris: { quoteStandard, getMessages },
    relayer: { supports: () => true, submitMint, reconcileMint: vi.fn<CctpRelayer['reconcileMint']>() },
  });
  const transfer = await bridge.create(owner, vault, request);
  getMessages.mockResolvedValue([message(transfer.deposit!.intent)]);
  await bridge.submit(owner, vault, transfer.id, { sourceTransactionHash: hash });
  await bridge.runPending();
  await bridge.runPending();
  expect(submitMint).not.toHaveBeenCalled();
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject({ status: 'minting', error: 'CCTP_RELAY_JOURNAL_UNAVAILABLE' });
});

test('an expired worker lease cannot overwrite a burn another worker has verified', async () => {
  let now = start;
  const store = fundedVault();
  let entered!: () => void;
  let completeFirstPoll!: (records: CctpIrisMessage[]) => void;
  const pending = new Promise<CctpIrisMessage[]>(resolve => { completeFirstPoll = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const getMessages = vi.fn<CctpIrisClient['getMessages']>().mockImplementationOnce(() => { entered(); return pending; });
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['6-27']), now: () => now, iris: { quoteStandard, getMessages },
    relayer: { supports: () => true, submitMint: vi.fn<CctpRelayer['submitMint']>(), reconcileMint: vi.fn<CctpRelayer['reconcileMint']>() },
  });
  const transfer = await bridge.create(owner, vault, request);
  getMessages.mockResolvedValue([message(transfer.deposit!.intent)]);
  await bridge.submit(owner, vault, transfer.id, { sourceTransactionHash: hash });
  const firstRun = bridge.runPending();
  try {
    await started;
    now += 120_001;
    await bridge.runPending();
  } finally {
    completeFirstPoll([message({ ...transfer.deposit!.intent, amountUnits: '80' })]);
    await firstRun;
  }
  expect(getMessages).toHaveBeenCalledTimes(2);
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject({ status: 'minting', error: undefined });
});

test('an expired bridge worker cannot rebroadcast a mint after another worker verifies its receipt', async () => {
  let now = start;
  const store = fundedVault();
  let entered!: () => void;
  let finishPoll!: (result: Awaited<ReturnType<CctpRelayer['reconcileMint']>>) => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const poll = new Promise<Awaited<ReturnType<CctpRelayer['reconcileMint']>>>(resolve => { finishPoll = resolve; });
  const getMessages = vi.fn<CctpIrisClient['getMessages']>();
  const transactionHash = '99'.repeat(32);
  const broadcastMint = vi.fn<NonNullable<CctpRelayer['broadcastMint']>>().mockImplementation(async (_prepared, journal) => journal);
  const reconcileMint = vi.fn<CctpRelayer['reconcileMint']>()
    .mockImplementationOnce(() => { entered(); return poll; })
    .mockResolvedValue({ status: 'verification_failed', transactionHash });
  const bridge = new BridgeTransfers(store, {
    ready: new Set(['6-27']), now: () => now, iris: { quoteStandard, getMessages },
    relayer: { supports: () => true, submitMint: vi.fn(), reconcileMint, broadcastMint,
      async prepareMint() { return { transactionHash, signedTransaction: 'saved-envelope' }; } },
  });
  const transfer = await bridge.create(owner, vault, request);
  getMessages.mockResolvedValue([message(transfer.deposit!.intent)]);
  await bridge.submit(owner, vault, transfer.id, { sourceTransactionHash: hash });
  await bridge.runPending();
  await bridge.runPending();
  const firstRun = bridge.runPending();
  try {
    await started;
    now += 120_001;
    await bridge.runPending();
  } finally {
    finishPoll({ status: 'pending', transactionHash });
    await firstRun;
  }
  expect(await bridge.get(owner, vault, transfer.id)).toMatchObject({ status: 'verification_failed', destinationTransactionHash: transactionHash });
  expect(broadcastMint).not.toHaveBeenCalled();
});
