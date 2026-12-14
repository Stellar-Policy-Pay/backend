import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Keypair } from '@stellar/stellar-sdk';
import { expect, it, vi } from 'vitest';
import { runX402Example } from '../examples/x402-agent.js';
import { NETWORK, USDC_CONTRACT } from '../src/domain.js';
import { encodeX402Header } from '../src/x402.js';

it('resumes the same merchant checkout when receipt registration is interrupted', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'spp-x402-example-'));
  try {
    const file = join(directory, 'purchase.json');
    const origin = 'http://localhost:3000';
    const merchant = origin + '/api/demo/x402/data';
    const approvals = origin + '/api/v1/x402/authorizations';
    const id = '0x' + '1'.repeat(64);
    const transactionHash = '2'.repeat(64);
    const resource = { url: merchant };
    const requirements = {
      scheme: 'exact', network: NETWORK, asset: USDC_CONTRACT,
      payTo: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 3)).publicKey(), amount: '100000',
      maxTimeoutSeconds: 300, extra: { areFeesSponsored: true },
    };
    const payload = { x402Version: 2, accepted: requirements, resource, payload: { transaction: 'prepared-approval' } };
    const receipt = { success: true, network: NETWORK, transaction: transactionHash };
    let receiptAttempts = 0;
    const request = vi.fn<typeof fetch>(async (url, init) => {
      const target = String(url);
      const headers = new Headers(init?.headers);
      if (target === merchant) {
        expect(headers.has('authorization')).toBe(false);
        if (!headers.has('payment-signature'))
          return new Response('', { status: 402, headers: { 'PAYMENT-REQUIRED': encodeX402Header({ x402Version: 2, resource, accepts: [requirements] }) } });
        expect(headers.get('payment-signature')).toBe(encodeX402Header(payload));
        return Response.json({ readings: [3] }, { headers: { 'PAYMENT-RESPONSE': encodeX402Header(receipt) } });
      }
      expect(headers.get('authorization')).toBe('Bearer test-agent-key');
      if (target === approvals) {
        expect(JSON.parse(String(init?.body))).toMatchObject({ checkout: { resource, requirements }, idempotencyKey: expect.any(String) });
        return Response.json({ success: true, data: { id, status: 'queued' } }, { status: 202 });
      }
      if (target === approvals + '/' + id) return Response.json({ success: true, data: { id, status: 'awaiting_settlement', payload } });
      expect(target).toBe(approvals + '/' + id + '/receipt');
      expect(JSON.parse(String(init?.body))).toEqual({ transactionHash });
      if (++receiptAttempts === 1) return new Response(null, { status: 503 });
      return Response.json({ success: true, data: { id, status: 'settled', transactionHash } });
    });
    const config = { origin, agentKey: 'test-agent-key', statePath: file, fetch: request };
    await expect(runX402Example(config)).rejects.toThrow('receipt');
    await expect(runX402Example(config)).resolves.toMatchObject({ id, status: 'settled', transactionHash, resource: { readings: [3] } });

    expect(request.mock.calls.filter(([url]) => String(url) === approvals)).toHaveLength(1);
    expect(request.mock.calls.filter(([url, options]) => String(url) === merchant &&
      new Headers(options?.headers).has('payment-signature'))).toHaveLength(1);
  } finally { await rm(directory, { recursive: true }); }
});
