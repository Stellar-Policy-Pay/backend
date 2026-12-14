import { StrKey } from '@stellar/stellar-sdk';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, test, vi } from 'vitest';
import { prepareDestinationMint, prepareWithdrawal } from '../src/bridge/index.js';
import { createAptosMintHandler, hashAptosSignedTransaction, verifiesAptosMint, type AptosMintReceipt, type AptosMintTransport } from '../src/bridge/aptos-relay.js';
import { createAptosWireSigner } from '../src/bridge/aptos-wire.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const mockKey = `0x${'18'.repeat(32)}` as const;
const signedTransaction = '0x0123456789' as const;
const nonce = `0x${'32'.repeat(32)}` as const;
const attestation = `0x${'56'.repeat(65)}` as const;
const expected = (() => {
  const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 9, recipient: '0x42', amountUnits: '10', maxFeeUnits: '1' });
  const message = Buffer.alloc(376);
  message.writeBigUInt64BE(1n, 336);
  const prepared = prepareDestinationMint({ intent, nonce, message: `0x${message.toString('hex')}`, attestation, feeUnits: '1', netAmountUnits: '9' });
  if (prepared.family !== 'aptos') throw new Error('expected Aptos');
  return prepared;
})();

function successReceipt(hash: string): AptosMintReceipt {
  return {
    type: 'user_transaction', hash, success: true, version: '86',
    payload: { type: 'script_payload', code: { bytecode: expected.mint.bytecode }, type_arguments: [], arguments: [expected.message, attestation] },
    events: [
      { type: `${expected.messageTransmitter}::message_transmitter::MessageReceived`, data: {
        source_domain: expected.sourceDomain, nonce: BigInt(expected.nonce).toString(), sender: expected.expectedSender,
        finality_threshold_executed: 2000, message_body: `0x${expected.message.slice(2 + 148 * 2)}`,
      } },
      { type: `${expected.tokenMessenger}::token_messenger_minter::MintAndWithdraw`, data: {
        mint_recipient: '0x42', amount: '9', fee_collected: '1', mint_token: expected.token,
      } },
    ],
  };
}

describe('Aptos CCTP mint transport', () => {
  test('checks the exact V2 receive script, message and attestation and the official mint events', () => {
    const receipt = successReceipt(hashAptosSignedTransaction(signedTransaction));
    expect(verifiesAptosMint(expected, receipt)).toBe(true);
    const argumentsAsBytes = [expected.message, expected.attestation].map(hex => [...Buffer.from(hex.slice(2), 'hex')]);
    expect(verifiesAptosMint(expected, { ...receipt, payload: { ...receipt.payload!, arguments: argumentsAsBytes } })).toBe(true);
    expect(verifiesAptosMint(expected, { ...receipt, events: receipt.events?.slice(0, 1) })).toBe(false);
    expect(verifiesAptosMint(expected, { ...receipt, payload: { ...receipt.payload!, arguments: [expected.message, '0x12'] } })).toBe(false);
    expect(verifiesAptosMint(expected, { ...receipt, payload: { ...receipt.payload!, code: { bytecode: '0xaa' } } })).toBe(false);
    expect(verifiesAptosMint(expected, { ...receipt, success: false })).toBe(false);
  });

  test('prepares a deterministic journal without sending, and verifies an indexed matching receipt', async () => {
    const chainId = vi.fn(async () => ({ chainId: 2, ledgerTimestamp: '700000000000', ledgerVersion: '85', oldestLedgerVersion: '45' }));
    const signMint = vi.fn<AptosMintTransport['signMint']>().mockResolvedValue({ signedTransaction, expiresAt: 800_000_000 });
    const hash = hashAptosSignedTransaction(signedTransaction);
    const broadcastMint = vi.fn<AptosMintTransport['broadcastMint']>().mockResolvedValue(hash);
    const getTransaction = vi.fn<AptosMintTransport['getTransaction']>().mockResolvedValue(successReceipt(hash));
    const relay = createAptosMintHandler({ rpcUrl: 'https://aptos.example.invalid/v1', privateKey: mockKey }, { getNetwork: chainId, signMint, broadcastMint, getTransaction });
    const prepared = await relay.prepareMint!(expected);
    expect(prepared).toMatchObject({ transactionHash: hash, signedTransaction, preparedLedger: 85, expiresAt: 800_000_000 });
    expect(signMint).toHaveBeenCalledWith(expected.mint);
    expect(broadcastMint).not.toHaveBeenCalled();
    const sent = await relay.broadcastMint!(expected, prepared!);
    expect(sent.broadcastStatus).toBe('submitted');
    expect(broadcastMint).toHaveBeenCalledWith(signedTransaction);
    await expect(relay.reconcileMint(expected, hash, sent)).resolves.toMatchObject({ status: 'confirmed', ledger: 86 });
    await expect(relay.broadcastMint!(expected, { ...prepared!, transactionHash: nonce })).rejects.toMatchObject({ code: 'CCTP_MINT_JOURNAL_INVALID' });
    chainId.mockResolvedValue({ chainId: 1, ledgerTimestamp: '700000000000', ledgerVersion: '85', oldestLedgerVersion: '45' });
    await expect(relay.prepareMint!(expected)).rejects.toMatchObject({ code: 'CCTP_WRONG_NETWORK' });
  });

  test('retains the exact hash when a send times out and checks chain time before a retry', async () => {
    const getNetwork = vi.fn<AptosMintTransport['getNetwork']>().mockResolvedValue({ chainId: 2, ledgerTimestamp: '700000000000', ledgerVersion: '85', oldestLedgerVersion: '45' });
    const relay = createAptosMintHandler({ rpcUrl: 'https://aptos.example.invalid/v1', privateKey: mockKey }, {
      getNetwork, signMint: async () => ({ signedTransaction, expiresAt: 800_000_000 }),
      broadcastMint: async () => { throw new Error('timeout'); }, getTransaction: async () => undefined,
    });
    const submitted = await relay.submitMint(expected);
    expect(submitted).toMatchObject({ transactionHash: hashAptosSignedTransaction(signedTransaction), broadcastStatus: 'unknown' });
    await expect(relay.reconcileMint(expected, submitted.transactionHash, submitted)).resolves.toMatchObject({ status: 'pending' });
    getNetwork.mockResolvedValue({ chainId: 2, ledgerTimestamp: '800001000000', ledgerVersion: '87', oldestLedgerVersion: '45' });
    await expect(relay.reconcileMint(expected, submitted.transactionHash, submitted)).resolves.toMatchObject({ status: 'failed' });
    getNetwork.mockResolvedValue({ chainId: 2, ledgerTimestamp: '800001000000', ledgerVersion: '87', oldestLedgerVersion: '86' });
    await expect(relay.reconcileMint(expected, submitted.transactionHash, submitted)).resolves.toMatchObject({ status: 'verification_failed' });
  });

  test('adopts a verified existing mint receipt when its CCTP nonce was consumed', async () => {
    const hash = hashAptosSignedTransaction(signedTransaction);
    const signMint = vi.fn<AptosMintTransport['signMint']>();
    const broadcastMint = vi.fn<AptosMintTransport['broadcastMint']>();
    const relay = createAptosMintHandler({ rpcUrl: 'https://aptos.example.invalid/v1', privateKey: mockKey }, {
      getNetwork: async () => ({ chainId: 2, ledgerTimestamp: '700000000000', ledgerVersion: '86', oldestLedgerVersion: '45' }),
      isNonceUsed: async () => true, findMintReceipts: async () => [successReceipt(hash)],
      signMint, broadcastMint, getTransaction: async () => successReceipt(hash),
    });
    await expect(relay.submitMint(expected)).resolves.toEqual({ transactionHash: hash, broadcastStatus: 'submitted' });
    expect(signMint).not.toHaveBeenCalled();
    expect(broadcastMint).not.toHaveBeenCalled();
  });

  test('signs the fixed Aptos raw BCS format and rejects signature and script mutations', () => {
    const signer = createAptosWireSigner(mockKey);
    const expiresAt = 1_800_000_000_000;
    const transaction = signer.signMint(expected.mint, 17n, 100n, expiresAt);
    const simulated = Buffer.from(transaction.simulation.slice(2), 'hex');
    const signed = Buffer.from(transaction.signed.slice(2), 'hex');
    expect(simulated.subarray(-64).equals(Buffer.alloc(64))).toBe(true);
    expect(signed.subarray(0, 32).toString('hex')).toBe(signer.address.slice(2));
    expect(signed.readBigUInt64LE(32)).toBe(17n);
    expect(signed[40]).toBe(0);
    expect(signer.verifies(transaction.signed, expected.mint, expiresAt)).toBe(true);
    signed[signed.length - 2] = signed[signed.length - 2]! ^ 1;
    expect(signer.verifies(`0x${signed.toString('hex')}`, expected.mint, expiresAt)).toBe(false);
    expect(signer.verifies(transaction.signed, { ...expected.mint, bytecode: '0x01' }, expiresAt)).toBe(false);
  });

  test('runs the configured Aptos relay against a local RPC with a signed BCS envelope', async () => {
    const received: { path: string; contentType?: string; body: Buffer }[] = [];
    const account = createAptosWireSigner(mockKey);
    let transactionHash: string | undefined;
    const replies = new Map<string, unknown>([
      ['/v1', { chain_id: 2, ledger_timestamp: '700000000000', ledger_version: '85', oldest_ledger_version: '45' }],
      ['/v1/view', [false]],
      [`/v1/accounts/${account.address}`, { sequence_number: '3', authentication_key: account.address }],
      ['/v1/estimate_gas_price', { gas_estimate: 100, deprioritized_gas_estimate: 100, prioritized_gas_estimate: 100 }],
      ['/v1/transactions/simulate', [{ success: true }]],
    ]);
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        const path = new URL(request.url!, 'http://localhost').pathname.replace(/\/$/, '');
        const body = Buffer.concat(chunks);
        received.push({ path, contentType: request.headers['content-type'], body });
        if (path === '/v1/transactions' && body.length > 0) {
          transactionHash = hashAptosSignedTransaction(`0x${body.toString('hex')}`);
          replies.set(path, { hash: transactionHash });
          replies.set(`/v1/transactions/by_hash/${transactionHash}`, successReceipt(transactionHash));
        }
        response.writeHead(replies.has(path) ? 200 : 404, { 'content-type': 'application/json' });
        response.end(JSON.stringify(replies.get(path) ?? { message: `Unexpected Aptos path ${path}` }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const { port } = server.address() as AddressInfo;
      const relay = createAptosMintHandler({ rpcUrl: `http://127.0.0.1:${port}/v1`, privateKey: mockKey });
      const prepared = await relay.prepareMint!(expected);
      expect(received.map(call => call.path)).not.toContain('/v1/transactions');
      expect(received.find(call => call.path === '/v1/transactions/simulate')?.body.subarray(-64)).toEqual(Buffer.alloc(64));
      const signedBytes = Buffer.from(prepared!.signedTransaction!.slice(2), 'hex');
      const alteredBytes = Buffer.from(signedBytes);
      alteredBytes[alteredBytes.length - 1] = alteredBytes[alteredBytes.length - 1]! ^ 1;
      const altered = `0x${alteredBytes.toString('hex')}` as const;
      await expect(relay.broadcastMint!(expected, { ...prepared!, signedTransaction: altered,
        transactionHash: hashAptosSignedTransaction(altered) })).rejects.toMatchObject({ code: 'CCTP_MINT_JOURNAL_INVALID' });
      expect((await relay.broadcastMint!(expected, prepared!)).broadcastStatus).toBe('submitted');
      expect(transactionHash).toBe(prepared!.transactionHash);
      expect(received.find(call => call.path === '/v1/transactions')).toMatchObject({
        contentType: 'application/x.aptos.signed_transaction+bcs', body: signedBytes,
      });
      await expect(relay.reconcileMint(expected, prepared!.transactionHash, prepared)).resolves.toMatchObject({ status: 'confirmed' });
      replies.set('/v1/view', [true]);
      replies.set(`/v1/accounts/${account.address}/transactions`, [successReceipt(prepared!.transactionHash)]);
      await expect(relay.prepareMint!(expected)).resolves.toEqual({ transactionHash: prepared!.transactionHash, broadcastStatus: 'submitted' });
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  });
});
