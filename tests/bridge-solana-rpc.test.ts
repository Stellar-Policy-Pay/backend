import { ed25519 } from '@noble/curves/ed25519.js';
import { expect, test, vi } from 'vitest';
import { createSolanaRpcTransport } from '../src/bridge/solana-rpc.js';
import { decodeBase58 } from '../src/bridge/wire.js';

const seed = Buffer.alloc(32, 9);
const system = '11111111111111111111111111111111';
const program = 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC';

test('builds and signs a bounded Solana mint transaction with the configured fee payer', async () => {
  const requests = vi.fn<typeof fetch>(async (_url, init) => {
    const call = JSON.parse(String(init?.body)) as { method: string; id: string };
    expect(call.method).toBe('getLatestBlockhash');
    return Response.json({ jsonrpc: '2.0', id: call.id, result: { value: { blockhash: system } } });
  });
  const transport = createSolanaRpcTransport({ rpcUrl: 'http://127.0.0.1:8899', secret: '0x' + seed.toString('hex'),
    feeRecipient: program }, requests);
  expect(decodeBase58(transport.feePayer, 32)).toEqual(Buffer.from(ed25519.getPublicKey(seed)));
  const pda = await transport.deriveProgramAddress(program, [Buffer.from('message_transmitter')]);
  expect(decodeBase58(pda, 32)).toHaveLength(32);
  expect(() => ed25519.ExtendedPoint.fromHex(decodeBase58(pda, 32))).toThrow();

  const prepared = await transport.signMint({
    programAddress: program, accounts: [{ address: transport.feePayer, role: 3 }, { address: pda, role: 1 }],
    data: Buffer.from('f0da64d3df81e38f', 'hex'),
  });
  const raw = Buffer.from(prepared.signedTransaction, 'base64');
  expect(raw[0]).toBe(1);
  expect(raw.subarray(1, 65)).toEqual(decodeBase58(prepared.transactionHash, 64));
  expect(ed25519.verify(raw.subarray(1, 65), raw.subarray(65), ed25519.getPublicKey(seed))).toBe(true);
  expect(raw.subarray(65, 69)).toEqual(Buffer.of(1, 0, 2, 4));
  expect(raw.subarray(69, 101)).toEqual(Buffer.from(ed25519.getPublicKey(seed)));
  expect(raw.length).toBeLessThan(1232);
});

test('rejects a malformed Solana keypair and an unexpected RPC response', async () => {
  const settings = { rpcUrl: 'http://127.0.0.1:8899', feeRecipient: program };
  expect(() => createSolanaRpcTransport({ ...settings, secret: '0x' + Buffer.alloc(64, 1).toString('hex') })).toThrow('keypair');
  const request: typeof fetch = async () => Response.json({ jsonrpc: '2.0', id: 'other-call', result: system });
  const transport = createSolanaRpcTransport({ ...settings, secret: '0x' + seed.toString('hex') }, request);
  await expect(transport.getGenesisHash()).rejects.toMatchObject({ code: 'CCTP_SOLANA_RPC' });
});
