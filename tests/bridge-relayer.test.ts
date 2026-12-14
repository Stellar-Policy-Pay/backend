import { Account, Address, Keypair, nativeToScVal, Networks, rpc, SorobanDataBuilder, StrKey, Transaction, xdr } from '@stellar/stellar-sdk';
import { keccak256, parseTransaction, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { expect, test, vi } from 'vitest';
import { createCctpRelayer, prepareDeposit, prepareDestinationMint, prepareWithdrawal, type CctpIntent, type EvmMintTransport, type StellarMintRpc } from '../src/bridge/index.js';
import { USDC_ISSUER } from '../src/domain.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 5));
const wallet = '0x1234567890123456789012345678901234567890';
const secret = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13));
const fakePrivateKey: Hex = `0x${'10'.repeat(32)}`;
const now = 1_790_000_000_000;

const preparedMint = (intent: CctpIntent) => prepareDestinationMint({
  intent, nonce: `0x${'03'.repeat(32)}`, message: `0x${'40'.repeat(376)}`, attestation: `0x${'07'.repeat(65)}`,
  feeUnits: '0', netAmountUnits: intent.amountUnits,
});

function contractEvent(contract: string, topics: xdr.ScVal[], data: xdr.ScVal) {
  return new xdr.ContractEvent({ ext: xdr.ExtensionPoint.v0(), contractId: new xdr.ContractId(StrKey.decodeContract(contract)),
    type: xdr.ContractEventType.contract, body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })) });
}

test('a failed Stellar simulation can be retried before any mint is broadcast', async () => {
  const sendTransaction = vi.fn<StellarMintRpc['sendTransaction']>();
  const simulateTransaction = vi.fn<StellarMintRpc['simulateTransaction']>()
    .mockResolvedValueOnce({ id: 'temporarily unavailable', latestLedger: 399, events: [], _parsed: true, error: 'HostError' })
    .mockResolvedValue({ id: 'simulate', latestLedger: 400, events: [], _parsed: true,
      transactionData: new SorobanDataBuilder().setResourceFee(1000), minResourceFee: '1000', result: { auth: [], retval: xdr.ScVal.scvVoid() } });
  const stellar: StellarMintRpc = {
    async getNetwork() { return { passphrase: Networks.TESTNET, protocolVersion: '27' }; },
    async getAccount(source) { return new Account(source, '15'); },
    simulateTransaction, sendTransaction, getTransaction: vi.fn(),
  };
  const relay = createCctpRelayer({ stellar: { rpcUrl: 'http://127.0.0.1:59999', secret: secret.secret() } }, { stellar, now: () => now });
  const mint = preparedMint(prepareDeposit({ sourceDomain: 6, sourceAddress: wallet, vaultAddress: vault, amountUnits: '1000000', maxFeeUnits: '0' }).intent);

  await expect(relay.prepareMint!(mint)).rejects.toMatchObject({ code: 'CCTP_MINT_REJECTED', status: 503 });
  await expect(relay.prepareMint!(mint)).resolves.toMatchObject({ preparedLedger: 400, signedTransaction: expect.any(String) });
  expect(sendTransaction).not.toHaveBeenCalled();
});

test('the Stellar relay uses a distinct source and retains the hash on uncertain broadcast', async () => {
  const sendTransaction = vi.fn<StellarMintRpc['sendTransaction']>().mockRejectedValue(new Error('transport timeout'));
  const getNetwork = vi.fn<StellarMintRpc['getNetwork']>().mockResolvedValue({ passphrase: Networks.TESTNET, protocolVersion: '27' });
  let latestLedgerCloseTime = Math.floor(now / 1000);
  const getTransaction = vi.fn<StellarMintRpc['getTransaction']>(async txHash => ({ status: rpc.Api.GetTransactionStatus.NOT_FOUND, txHash,
    latestLedger: 420, latestLedgerCloseTime, oldestLedger: 300, oldestLedgerCloseTime: Math.floor(now / 1000) - 600 }));
  const stellar: StellarMintRpc = {
    getNetwork,
    async getAccount(source) { return new Account(source, '15'); },
    async simulateTransaction() { return { id: 'simulate', latestLedger: 400, events: [], _parsed: true,
      transactionData: new SorobanDataBuilder().setResourceFee(1000), minResourceFee: '1000', result: { auth: [], retval: xdr.ScVal.scvVoid() } }; },
    sendTransaction, getTransaction,
  };
  const relay = createCctpRelayer({ stellar: { rpcUrl: 'http://127.0.0.1:59999', secret: secret.secret() } }, { stellar, now: () => now });
  const mint = preparedMint(prepareDeposit({ sourceDomain: 6, sourceAddress: wallet, vaultAddress: vault, amountUnits: '1000000', maxFeeUnits: '0' }).intent);
  if (mint.family !== 'stellar') throw new Error('expected Stellar mint');
  expect(relay.supports(27)).toBe(true);
  expect(relay.supports(0)).toBe(false);
  expect(relay.supports(200)).toBe(false);
  const result = await relay.submitMint(mint);
  const sent = sendTransaction.mock.calls[0]?.[0];
  if (!(sent instanceof Transaction)) throw new Error('expected a Soroban transaction');
  expect(sent.source).toBe(secret.publicKey());
  expect(sent.signatures).toHaveLength(1);
  expect(result.transactionHash).toBe(Buffer.from(sent.hash()).toString('hex'));
  expect(result.expiresAt).toBeGreaterThan(now);
  const envelope = sent.toEnvelope();
  if (envelope.type !== 'envelopeTypeTx') throw new Error('expected a transaction envelope');
  const unsigned = new Transaction(xdr.TransactionEnvelope.envelopeTypeTx(new xdr.TransactionV1Envelope({
    tx: envelope.value.tx, signatures: [],
  })), Networks.TESTNET);
  await expect(relay.broadcastMint!(mint, { ...result, signedTransaction: unsigned.toXDR() }))
    .rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
  await expect(relay.reconcileMint(mint, result.transactionHash)).resolves.toMatchObject({ status: 'pending' });
  const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex, 'hex'));
  const events = [
    contractEvent(mint.messageTransmitter, [xdr.ScVal.scvSymbol('message_received'), new Address(mint.contract).toScVal(),
      bytes(mint.nonce.slice(2)), xdr.ScVal.scvU32(2000)], xdr.ScVal.scvMap(Object.entries({
      source_domain: xdr.ScVal.scvU32(mint.sourceDomain), sender: bytes(mint.expectedSender.slice(2)), message_body: bytes(mint.message.slice(298)),
    }).map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })))),
    contractEvent(mint.token, [xdr.ScVal.scvSymbol('transfer'), new Address(mint.contract).toScVal(), new Address(vault).toScVal(),
      xdr.ScVal.scvString(`USDC:${USDC_ISSUER}`)], nativeToScVal(BigInt(mint.expectedAmountUnits), { type: 'i128' })),
  ];
  getTransaction.mockResolvedValueOnce({ status: rpc.Api.GetTransactionStatus.SUCCESS, txHash: result.transactionHash, ledger: 401,
    latestLedger: 420, latestLedgerCloseTime, oldestLedger: 300, oldestLedgerCloseTime: Math.floor(now / 1000) - 600,
    createdAt: Math.floor(now / 1000), applicationOrder: 1, feeBump: false, envelopeXdr: envelope,
    resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0() }),
    resultMetaXdr: xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], txChangesAfter: [],
      sorobanMeta: null, events: [], diagnosticEvents: [], operations: [new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), changes: [], events })] })),
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
  });
  await expect(relay.reconcileMint(mint, result.transactionHash, result)).resolves.toMatchObject({ status: 'confirmed', ledger: 401 });
  latestLedgerCloseTime = Math.floor(result.expiresAt! / 1000) + 1;
  await expect(relay.reconcileMint(mint, result.transactionHash, result)).resolves.toMatchObject({ status: 'failed' });
  getNetwork.mockResolvedValue({ passphrase: Networks.PUBLIC, protocolVersion: '27' });
  await expect(relay.submitMint(mint)).rejects.toMatchObject({ code: 'CCTP_WRONG_NETWORK' });
  expect(sendTransaction).toHaveBeenCalledTimes(1);
});

test('the supplied EVM private key signs the fixed Testnet calldata through viem', async () => {
  const replies: Record<string, unknown> = {
    eth_chainId: '0x14a34', eth_call: `0x${'0'.repeat(63)}1`, eth_getTransactionCount: '0x2', eth_estimateGas: '0x20000',
    eth_getBlockByNumber: { baseFeePerGas: '0x7', number: '0x10', transactions: [] }, eth_maxPriorityFeePerGas: '0x2', eth_gasPrice: '0x9',
    eth_blockNumber: '0x10', eth_getTransactionReceipt: null,
  };
  const mint = preparedMint(prepareWithdrawal({ sourceAddress: vault, destinationDomain: 6, recipient: wallet, amountUnits: '1000000', maxFeeUnits: '0' }).intent);
  if (mint.family !== 'evm') throw new Error('expected EVM');
  const submitted: Hex[] = [];
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input, init) => {
    const raw = input instanceof Request ? await input.json() : JSON.parse(String(init?.body));
    const method = raw.method as string;
    if (method === 'eth_sendRawTransaction') {
      const payload = raw.params[0] as Hex;
      submitted.push(payload);
      return Response.json({ jsonrpc: '2.0', id: raw.id, result: keccak256(payload) });
    }
    if (!Object.hasOwn(replies, method)) throw new Error(`Unexpected RPC method ${method}`);
    return Response.json({ jsonrpc: '2.0', id: raw.id, result: replies[method] });
  });
  vi.stubGlobal('fetch', fetch);
  try {
    const relay = createCctpRelayer({ evm: [{ domain: 6, rpcUrl: 'https://testnet.example.invalid', privateKey: fakePrivateKey }] });
    const result = await relay.submitMint(mint);
    expect(result.broadcastStatus).toBe('submitted');
    const tx = parseTransaction(submitted[0]!);
    expect(tx).toMatchObject({ chainId: 84532, nonce: 2, data: mint.mint.data });
    expect(tx.to?.toLowerCase()).toBe(mint.mint.to.toLowerCase());
    const unrelated = await privateKeyToAccount(fakePrivateKey).signTransaction({ type: 'legacy', chainId: 84532,
      nonce: 2, gas: 21_000n, gasPrice: 9n, to: mint.mint.to, data: '0x' });
    await expect(relay.broadcastMint!(mint, { transactionHash: keccak256(unrelated), signedTransaction: unrelated }))
      .rejects.toMatchObject({ code: 'CCTP_JOURNAL_MISMATCH' });
    expect(submitted).toHaveLength(1);
    await expect(relay.reconcileMint(mint, result.transactionHash)).resolves.toMatchObject({ status: 'pending' });
  } finally { vi.unstubAllGlobals(); }
});

test('an EVM relay retires a missing journal only after a finalized nonce advance and a mint receipt lookup', async () => {
  const mint = preparedMint(prepareWithdrawal({ sourceAddress: vault, destinationDomain: 6, recipient: wallet, amountUnits: '1000000', maxFeeUnits: '0' }).intent);
  if (mint.family !== 'evm') throw new Error('expected EVM');
  let finalizedNonce = '0x2';
  let mintEvents: unknown[] = [];
  const replies: Record<string, unknown> = {
    eth_chainId: '0x14a34', eth_call: `0x${'0'.repeat(63)}1`, eth_estimateGas: '0x20000',
    eth_getBlockByNumber: { baseFeePerGas: '0x7', number: '0x10', transactions: [] }, eth_maxPriorityFeePerGas: '0x2', eth_gasPrice: '0x9',
    eth_blockNumber: '0x10', eth_getTransactionReceipt: null,
  };
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async (input, init) => {
    const { method, params, id } = input instanceof Request ? await input.json() : JSON.parse(String(init?.body));
    const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result });
    if (method === 'eth_getTransactionCount') return reply(params[1] === 'finalized' ? finalizedNonce : '0x2');
    if (method === 'eth_getLogs') {
      expect(params[0]).toMatchObject({ address: mint.messageTransmitter, fromBlock: '0x10', toBlock: 'finalized' });
      expect(params[0].topics[2]).toBe(mint.nonce);
      return reply(mintEvents);
    }
    if (!Object.hasOwn(replies, method)) throw new Error(`Unexpected RPC method ${method}`);
    return reply(replies[method]);
  });
  vi.stubGlobal('fetch', fetcher);
  try {
    const relay = createCctpRelayer({ evm: [{ domain: 6, rpcUrl: 'https://testnet.example.invalid', privateKey: fakePrivateKey }] });
    const journal = (await relay.prepareMint!(mint))!;
    expect(journal.preparedLedger).toBe(16);
    const reconcile = () => relay.reconcileMint(mint, journal.transactionHash, journal);
    await expect(reconcile()).resolves.toMatchObject({ status: 'pending' });
    finalizedNonce = '0x3';
    mintEvents = [{ transactionHash: `0x${'12'.repeat(32)}`, removed: false }, { transactionHash: `0x${'34'.repeat(32)}`, removed: false }];
    await expect(reconcile()).rejects.toMatchObject({ code: 'CCTP_EVM_RECEIPT_UNAVAILABLE', status: 503 });
    mintEvents = [];
    await expect(reconcile()).resolves.toMatchObject({ status: 'failed' });
  } finally { vi.unstubAllGlobals(); }
});

test('the EVM relay scopes a signed mint to the configured chain and verifies receipt evidence', async () => {
  const signMint = vi.fn<EvmMintTransport['signMint']>().mockResolvedValue('0x0102');
  const sendRawTransaction = vi.fn<EvmMintTransport['sendRawTransaction']>().mockRejectedValue(new Error('temporary RPC fault'));
  const evm: EvmMintTransport = {
    getChainId: async () => 84532,
    simulateMint: vi.fn(async () => undefined), signMint, sendRawTransaction,
    getTransactionReceipt: async transactionHash => ({ status: 'success', transactionHash, blockNumber: 17n, logs: [] }),
  };
  const relay = createCctpRelayer({ evm: [{ domain: 6, rpcUrl: 'http://127.0.0.1:59998', privateKey: fakePrivateKey }] }, { evm: new Map([[6, evm]]) });
  const mint = preparedMint(prepareWithdrawal({ sourceAddress: vault, destinationDomain: 6, recipient: wallet, amountUnits: '1000000', maxFeeUnits: '0' }).intent);
  if (mint.family !== 'evm') throw new Error('expected EVM');
  expect(relay.supports(6)).toBe(true);
  const result = await relay.submitMint(mint);
  expect(result.transactionHash).toBe(keccak256('0x0102'));
  expect(signMint).toHaveBeenCalledWith(mint.mint);
  await expect(relay.reconcileMint(mint, result.transactionHash)).resolves.toMatchObject({ status: 'verification_failed' });
  await expect(relay.submitMint({ ...mint, chainId: 1 })).rejects.toMatchObject({ code: 'CCTP_WRONG_NETWORK' });
  expect(sendRawTransaction).toHaveBeenCalledTimes(1);
});
