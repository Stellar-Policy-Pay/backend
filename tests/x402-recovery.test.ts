import { Account, Address, Contract, Keypair, Operation, rpc, StrKey, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { NETWORK_PASSPHRASE, USDC_CONTRACT, USDC_ISSUER } from '../src/domain.js';
import { address, i128 } from '../src/stellar-xdr.js';
import { findX402Receipt, scanX402Receipts, type X402RecoveryRpc } from '../src/x402-recovery.js';

const signer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 12));
const relayer = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 13));
const payer = StrKey.encodeContract(Buffer.alloc(32, 14));
const recipient = signer.publicKey();
const units = '100000';
const expiry = 1250;
const token = new Contract(USDC_CONTRACT);
const indexedTopics = [xdr.ScVal.scvSymbol('transfer'), address(payer), address(recipient), xdr.ScVal.scvString('USDC:' + USDC_ISSUER)];
const contractId = new xdr.ContractId(StrKey.decodeContract(USDC_CONTRACT));
const history = { latestLedger: 1300, oldestLedger: 500, latestLedgerCloseTime: 100_000, oldestLedgerCloseTime: 96_000 };
const eventHistory = { ...history, latestLedgerCloseTime: '100000', oldestLedgerCloseTime: '96000' };

function envelope(nonce: bigint, confirmed = false) {
  const fn = new xdr.InvokeContractArgs({ contractAddress: new Address(USDC_CONTRACT).toScAddress(),
    functionName: 'transfer', args: [address(payer), address(recipient), i128(units)] });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(payer).toScAddress(), nonce, signatureExpirationLedger: expiry, signature: xdr.ScVal.scvU32(1),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(fn), subInvocations: [],
    }),
  });
  const op = Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(fn), auth: [auth] });
  const account = confirmed ? relayer : signer;
  const tx = new TransactionBuilder(new Account(account.publicKey(), confirmed ? '42' : '2'), {
    networkPassphrase: NETWORK_PASSPHRASE, fee: '100',
  }).addOperation(op).setTimebounds(0, 100_000).build();
  if (confirmed) tx.sign(relayer);
  return tx;
}

type Envelope = ReturnType<typeof envelope>;

function indexed(transactionHash: string, ledger = 1200, amount = units): rpc.Api.EventResponse {
  return { id: 'event-' + transactionHash, type: 'contract', ledger, ledgerClosedAt: '2026-12-11T08:00:00Z',
    transactionIndex: 1, operationIndex: 1, txHash: transactionHash, contractId: token, topic: indexedTopics, value: i128(amount) };
}

function result(tx: Envelope, ledger = 1200, amount = units): rpc.Api.GetSuccessfulTransactionResponse {
  const event = new xdr.ContractEvent({ ext: xdr.ExtensionPoint.v0(), contractId, type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics: indexedTopics, data: i128(amount) })) });
  const meta = xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext: xdr.ExtensionPoint.v0(),
    txChangesBefore: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [],
    operations: [new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), events: [event], changes: [] })] }));
  return { ...history, status: rpc.Api.GetTransactionStatus.SUCCESS, txHash: Buffer.from(tx.hash()).toString('hex'),
    feeBump: false, ledger, createdAt: 99_500, applicationOrder: 1, envelopeXdr: tx.toEnvelope(), resultMetaXdr: meta,
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
    resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result: xdr.TransactionResultResult.txSuccess([]), ext: xdr.TransactionResultExt.v0() }) };
}

function fixture(receipts: readonly rpc.Api.GetSuccessfulTransactionResponse[], derivative = receipts.map(item => indexed(item.txHash))) {
  const read = vi.fn<X402RecoveryRpc['getTransaction']>(async txHash => receipts.find(item => item.txHash === txHash)
    ?? { ...history, txHash, status: rpc.Api.GetTransactionStatus.NOT_FOUND });
  const scan = vi.fn<X402RecoveryRpc['getEvents']>().mockResolvedValue({ ...eventHistory, cursor: '', events: derivative });
  const latest = vi.fn<X402RecoveryRpc['getLatestLedger']>().mockResolvedValue({ sequence: history.latestLedger } as rpc.Api.GetLatestLedgerResponse);
  return { rpc: { getTransaction: read, getEvents: scan, getLatestLedger: latest }, read, scan, latest };
}

describe('x402 receipt recovery', () => {
  it('uses the exact signed Soroban authorization through a different fee-paying envelope', async () => {
    const expected = envelope(44n);
    const other = result(envelope(43n, true));
    const verified = result(envelope(44n, true));
    const { rpc: sample, scan, read } = fixture([other, verified]);
    await expect(findX402Receipt(sample, { transaction: expected.toXDR(), preparedLedger: 1100 }))
      .resolves.toEqual({ payer, ledger: 1200, transactionHash: verified.txHash });
    expect(scan.mock.calls[0]?.[0]).toMatchObject({ startLedger: 1100,
      filters: [{ type: 'contract', contractIds: [USDC_CONTRACT], topics: [indexedTopics.map(part => part.toXdr('base64'))] }] });
    expect(read).toHaveBeenCalledWith(verified.txHash);
    expect(Buffer.from(expected.hash()).toString('hex')).not.toBe(verified.txHash);
  });

  it('rejects a receipt with a mismatched transfer and an RPC envelope with a conflicting hash', async () => {
    const authorization = { transaction: envelope(44n).toXDR() };
    const wrongAmount = result(envelope(44n, true), 1200, '85000');
    const conflict = { ...result(envelope(44n, true)), txHash: 'a'.repeat(64) };
    const sample = fixture([wrongAmount, conflict]);
    await expect(findX402Receipt(sample.rpc, authorization)).resolves.toBeUndefined();
    expect(sample.read).toHaveBeenCalledTimes(2);
  });

  it('keeps recovery pending when the matching event is indexed before its transaction', async () => {
    const authorization = { transaction: envelope(44n).toXDR(), preparedLedger: 1100 };
    const receipt = result(envelope(44n, true));
    const sample = fixture([], [indexed(receipt.txHash)]);
    await expect(findX402Receipt(sample.rpc, authorization)).rejects.toThrow('Stellar x402 receipt lookup was unavailable.');
    sample.read.mockResolvedValueOnce(receipt);
    await expect(findX402Receipt(sample.rpc, authorization)).resolves.toMatchObject({ transactionHash: receipt.txHash });
  });

  it('looks in the saved authorization ledger range after a long worker interruption', async () => {
    const authorization = { transaction: envelope(44n).toXDR(), preparedLedger: 1100 };
    const receipt = result(envelope(44n, true));
    const sample = fixture([receipt]);
    sample.latest.mockResolvedValue({ sequence: 2000 } as rpc.Api.GetLatestLedgerResponse);
    await expect(findX402Receipt(sample.rpc, authorization)).resolves.toMatchObject({ transactionHash: receipt.txHash });
    expect(sample.scan.mock.calls[0]?.[0]).toMatchObject({ startLedger: 1100, endLedger: 1251 });
  });

  it('pages without rechecking a bad transaction or querying beyond the authorization ledger', async () => {
    const expected = envelope(44n);
    const matched = result(envelope(44n, true));
    const earlier = result(envelope(43n, true));
    const sample = fixture([matched, earlier]);
    sample.scan.mockReset()
      .mockResolvedValueOnce({ ...eventHistory, cursor: 'page-two', events: [indexed(earlier.txHash), indexed(earlier.txHash)] })
      .mockResolvedValueOnce({ ...eventHistory, cursor: 'page-three', events: [indexed(matched.txHash, 1251), indexed(matched.txHash)] });
    await expect(findX402Receipt(sample.rpc, { transaction: expected.toXDR() }))
      .resolves.toEqual({ payer, ledger: 1200, transactionHash: matched.txHash });
    expect(sample.scan).toHaveBeenCalledTimes(2);
    expect(sample.scan.mock.calls[1]?.[0]).toMatchObject({ cursor: 'page-two' });
    expect(sample.read.mock.calls.map(arguments_ => arguments_[0])).toEqual([earlier.txHash, matched.txHash]);
  });

  it('keeps a capped receipt scan distinct from a complete scan without a match', async () => {
    const authorization = { transaction: envelope(44n).toXDR(), preparedLedger: 1100 };
    const receipts = Array.from({ length: 12 }, (_, index) => result(envelope(BigInt(index), true)));
    const sample = fixture(receipts);
    sample.scan.mockResolvedValueOnce({ ...eventHistory, cursor: 'next-receipts', events: receipts.map(item => indexed(item.txHash)) });

    await expect(findX402Receipt(sample.rpc, authorization)).rejects.toThrow('Stellar x402 receipt lookup is incomplete.');
    expect(sample.read).toHaveBeenCalledTimes(12);
    expect(sample.scan).toHaveBeenCalledOnce();
  });

  it('resumes from the last fully inspected page and finds the matching receipt', async () => {
    const authorization = { transaction: envelope(44n).toXDR(), preparedLedger: 1100 };
    const earlier = [41n, 42n, 43n].map(nonce => result(envelope(nonce, true)));
    const matched = result(envelope(44n, true));
    const sample = fixture([...earlier, matched]);
    earlier.forEach((receipt, index) => sample.scan.mockResolvedValueOnce({
      ...eventHistory, cursor: `page-${index + 2}`, events: [indexed(receipt.txHash)],
    }));
    sample.scan.mockResolvedValueOnce({ ...eventHistory, cursor: '', events: [indexed(matched.txHash)] });

    const continuation = { startLedger: 1100, cursor: 'page-4' };
    await expect(scanX402Receipts(sample.rpc, authorization)).resolves.toEqual(continuation);
    await expect(scanX402Receipts(sample.rpc, { ...authorization, continuation }))
      .resolves.toEqual({ payer, transactionHash: matched.txHash, ledger: 1200 });
    expect(sample.scan.mock.calls[3]?.[0]).toMatchObject({ cursor: continuation.cursor });
    expect(sample.read.mock.calls.map(([hash]) => hash)).toEqual([...earlier, matched].map(receipt => receipt.txHash));
  });

  it('keeps recovery unavailable when the RPC history omits the saved start ledger', async () => {
    const authorization = { transaction: envelope(44n).toXDR(), preparedLedger: 1100 };
    const sample = fixture([]);
    sample.scan.mockResolvedValueOnce({ ...eventHistory, oldestLedger: 1101, cursor: '', events: [] });

    await expect(findX402Receipt(sample.rpc, authorization)).rejects.toThrow('Stellar x402 receipt lookup was unavailable.');
  });

  it('skips the network for malformed or unsigned input', async () => {
    const unsigned = new TransactionBuilder(new Account(signer.publicKey(), '0'), { networkPassphrase: NETWORK_PASSPHRASE, fee: '100' })
      .addOperation(token.call('transfer', address(payer), address(recipient), i128(units))).setTimebounds(0, 100_000).build();
    const sample = fixture([]);
    await expect(findX402Receipt(sample.rpc, { transaction: 'invalid' })).resolves.toBeUndefined();
    await expect(findX402Receipt(sample.rpc, { transaction: unsigned.toXDR() })).resolves.toBeUndefined();
    expect(sample.latest).not.toHaveBeenCalled();
  });
});
