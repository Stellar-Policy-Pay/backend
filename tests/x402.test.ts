import { createHash } from 'node:crypto';
import { Account, Contract, Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { describe, expect, it, vi } from 'vitest';
import { MAX_UNITS, NETWORK, NETWORK_PASSPHRASE, USDC_CONTRACT } from '../src/domain.js';
import { address, i128 } from '../src/stellar-xdr.js';
import { x402ApprovalSignature, x402CheckoutSchema } from '../src/x402.js';
import { createX402Merchant } from '../src/x402-merchant.js';

const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
const recipient = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 9)).publicKey();
const payer = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
const appOrigin = 'http://localhost:3000';
const resource = { url: appOrigin + '/api/demo/x402/data' };
const requirements = {
  scheme: 'exact', network: NETWORK, asset: USDC_CONTRACT, payTo: recipient,
  amount: '100000', maxTimeoutSeconds: 300, extra: { areFeesSponsored: true },
};

const wrap = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64');
const parse = (encoded: string | null) => JSON.parse(Buffer.from(encoded ?? '', 'base64').toString('utf8'));

function signedRequest(amount = requirements.amount) {
  const tx = new TransactionBuilder(new Account(executor.publicKey(), '0'), {
    fee: '100', networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(USDC_CONTRACT).call('transfer', address(payer), address(recipient), i128(amount)))
    .setTimebounds(0, 300).build();
  return new Request(resource.url, {
    headers: { 'PAYMENT-SIGNATURE': wrap({
      x402Version: 2, accepted: requirements, resource, payload: { transaction: tx.toXDR() },
    }) },
  });
}

describe('Stellar x402', () => {
  it('validates the exact, native Stellar USDC checkout and bounds Stellar subunits', () => {
    expect(x402CheckoutSchema.parse({ resource, requirements })).toEqual({ resource, requirements });
    for (const bad of [
      { amount: '0' }, { amount: '1.2' }, { amount: (MAX_UNITS + 1n).toString() }, { maxTimeoutSeconds: 301 },
      { network: 'stellar:pubnet' }, { asset: recipient }, { extra: { areFeesSponsored: false } },
    ]) expect(x402CheckoutSchema.safeParse({ resource, requirements: { ...requirements, ...bad } }).success).toBe(false);
    expect(x402CheckoutSchema.safeParse({ resource: { url: 'http://merchant.example/data' }, requirements }).success).toBe(false);
  });

  it('signs the ordered Soroban approval proof with the exact vault digest', () => {
    const payment = {
      id: '0x' + '11'.repeat(32), requestHash: '0x' + '22'.repeat(32),
      genlayerHash: '0x' + '33'.repeat(32), policyVersion: 18,
    };
    const proof = x402ApprovalSignature(payment, 1000, Buffer.alloc(32, 0x44), executor);
    expect(proof.type).toBe('scvMap');
    if (proof.type !== 'scvMap' || !proof.value) throw new Error('Missing signature map');
    const fields = proof.value.map(({ key, val }) => [key.value, val] as const);
    expect(fields.map(([key]) => key)).toEqual([
      'decision_ref', 'policy_version', 'request_hash', 'request_id', 'signature', 'valid_until',
    ]);
    expect(fields[0]?.[1]).toMatchObject({ type: 'scvBytes' });
    expect(fields[1]?.[1].value).toBe(18);
    expect(fields[5]?.[1].value).toBe(1000n);
    const signature = fields[4]?.[1];
    if (!signature || signature.type !== 'scvBytes') throw new Error('Missing signed proof');
    const digest = createHash('sha256').update('SPP_X402_V1', 'ascii')
      .update('44'.repeat(32) + '11'.repeat(32) + '22'.repeat(32) + '33'.repeat(32) +
        '00000012' + '00000000000003e8', 'hex').digest();
    expect(executor.verify(digest, signature.value.value)).toBe(true);
    expect(() => x402ApprovalSignature({ ...payment, genlayerHash: undefined }, 1000, Buffer.alloc(32), executor))
      .toThrow('finalized');
  });
});

describe('x402 data merchant', () => {
  it('returns a standard 402 challenge before sending any facilitator request', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const merchant = createX402Merchant({ appOrigin, recipient, fetch: fetcher });
    const response = await merchant(new Request(resource.url));
    expect(response.status).toBe(402);
    expect(parse(response.headers.get('PAYMENT-REQUIRED'))).toMatchObject({
      x402Version: 2, resource, accepts: [requirements],
    });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('verifies and settles the quoted payout once and returns the same payment receipt on retry', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ isValid: true, payer }))
      .mockResolvedValueOnce(Response.json({ success: true, payer, network: NETWORK, transaction: 'a'.repeat(64) }));
    const merchant = createX402Merchant({ appOrigin, recipient, facilitatorApiKey: 'sample-api-key', fetch: fetcher });
    const responses = await Promise.all([merchant(signedRequest()), merchant(signedRequest())]);
    responses.push(await merchant(signedRequest()));
    for (const response of responses) {
      expect(response.status).toBe(200);
      expect(parse(response.headers.get('PAYMENT-RESPONSE'))).toMatchObject({
        success: true, payer, network: NETWORK, transaction: 'a'.repeat(64),
      });
      expect(await response.json()).toMatchObject({ dataset: expect.any(String), records: expect.any(Array) });
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
    for (const [index, operation] of ['verify', 'settle'].entries()) {
      const [url, init] = fetcher.mock.calls[index]!;
      expect(url).toBe('https://channels.openzeppelin.com/x402/testnet/' + operation);
      expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer sample-api-key');
      expect(init?.redirect).toBe('error');
      expect(JSON.parse(String(init?.body))).toMatchObject({
        x402Version: 2, paymentPayload: { x402Version: 2, accepted: requirements }, paymentRequirements: requirements,
      });
    }
  });

  it('rejects a mismatched transfer and rejects an unrelated facilitator receipt', async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({ isValid: true, payer }))
      .mockResolvedValueOnce(Response.json({ success: true, payer: recipient, network: NETWORK, transaction: 'a'.repeat(64) }));
    const merchant = createX402Merchant({ appOrigin, recipient, facilitatorApiKey: 'sample-api-key', fetch: fetcher });
    expect((await merchant(signedRequest('1'))).status).toBe(402);
    expect(fetcher).not.toHaveBeenCalled();
    const response = await merchant(signedRequest());
    expect(response.status).toBe(503);
    expect(response.headers.has('PAYMENT-RESPONSE')).toBe(false);
  });

  it('challenges malformed payment headers and reports unavailable sponsorship before handing out data', async () => {
    const fetcher = vi.fn<typeof fetch>();
    const merchant = createX402Merchant({ appOrigin, recipient, fetch: fetcher });
    const malformed = new Request(resource.url, { headers: { 'PAYMENT-SIGNATURE': Buffer.from('no JSON').toString('base64') } });
    expect((await merchant(malformed)).status).toBe(402);
    expect((await merchant(signedRequest())).status).toBe(503);
    const unsupported = await merchant(new Request(resource.url, { method: 'POST' }));
    expect(unsupported.status).toBe(405);
    expect(unsupported.headers.get('allow')).toBe('GET');
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('bounds and redacts failed facilitator responses', async () => {
    const oversized = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(32_769));
        controller.close();
      },
    });
    const fetcher = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response('provider details', { status: 500 }))
      .mockResolvedValueOnce(new Response(oversized))
      .mockResolvedValueOnce(Response.json({ isValid: false }));
    const merchant = createX402Merchant({ appOrigin, recipient, facilitatorApiKey: 'sample-api-key', fetch: fetcher });
    for (const attempt of [1, 2]) {
      const result = await merchant(signedRequest());
      expect(result.status, 'upstream attempt ' + attempt).toBe(503);
      expect(await result.json()).toEqual({ error: 'Payment settlement is unavailable. Retry the same authorization.' });
      expect(result.headers.has('PAYMENT-RESPONSE')).toBe(false);
    }
    expect((await merchant(signedRequest())).status).toBe(402);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
