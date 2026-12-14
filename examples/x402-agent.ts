import { randomUUID } from 'node:crypto';
import { readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { hash32, NETWORK } from '../src/domain.js';
import {
  decodeX402Header, encodeX402Header, x402CheckoutSchema, x402PayloadSchema, x402RequirementsSchema, x402ResourceSchema,
} from '../src/x402.js';

const requiredSchema = z.object({
  x402Version: z.literal(2), resource: x402ResourceSchema, accepts: z.array(x402RequirementsSchema).min(1).max(8),
});
const txHash = z.string().regex(/^[a-f0-9]{64}$/i).transform(hash => hash.toLowerCase());
const receiptSchema = z.object({ success: z.literal(true), network: z.literal(NETWORK), transaction: txHash });
const viewSchema = z.object({
  id: hash32, status: z.string(), payload: x402PayloadSchema.optional(), transactionHash: txHash.optional(),
});
const apiSchema = z.object({ success: z.literal(true), data: viewSchema });
const purchaseSchema = z.strictObject({
  origin: z.string(), checkout: x402CheckoutSchema, idempotencyKey: z.uuid(), id: hash32.optional(), transactionHash: txHash.optional(),
  resource: z.json().optional(),
});
type Purchase = z.infer<typeof purchaseSchema>;

const failedStatuses = new Set(['rejected', 'needs_information', 'expired', 'failed', 'verification_failed']);

async function readPurchase(path: string) {
  try { return purchaseSchema.parse(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return undefined;
  }
}

async function savePurchase(path: string, purchase: Purchase) {
  const temporary = path + '.' + randomUUID() + '.tmp';
  await writeFile(temporary, JSON.stringify(purchase) + '\n', { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, path); }
  catch (error) {
    await unlink(temporary).catch(() => {});
    throw error;
  }
}

type ExampleOptions = { origin: string; agentKey: string; statePath: string; fetch?: typeof fetch };

export async function runX402Example({ origin: originInput, agentKey, statePath, fetch: fetcher = fetch }: ExampleOptions) {
  const parsedOrigin = x402ResourceSchema.parse({ url: originInput });
  const origin = new URL(parsedOrigin.url).origin;
  const merchantUrl = origin + '/api/demo/x402/data';
  const approvals = origin + '/api/v1/x402/authorizations';
  if (!agentKey) throw new Error('Supply an agent key in SPP_AGENT_API_KEY.');

  async function api(url: string, label: string, body?: object) {
    const response = await fetcher(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { 'content-type': 'application/json', authorization: 'Bearer ' + agentKey },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      throw new Error(label + ' failed with HTTP ' + response.status + '. Retry with the same purchase file.');
    }
    return apiSchema.parse(await response.json()).data;
  }

  async function loadOrQuote() {
    const existing = await readPurchase(statePath);
    if (existing) return existing;
    const unpaid = await fetcher(merchantUrl, { redirect: 'error', signal: AbortSignal.timeout(20_000) });
    void unpaid.body?.cancel().catch(() => {});
    if (unpaid.status !== 402) throw new Error('The sample merchant did not issue a 402 challenge.');
    const offer = requiredSchema.parse(decodeX402Header(unpaid.headers.get('PAYMENT-REQUIRED')));
    const purchase = purchaseSchema.parse({
      origin, checkout: { resource: offer.resource, requirements: offer.accepts[0] }, idempotencyKey: randomUUID(),
    });
    try {
      await writeFile(statePath, JSON.stringify(purchase) + '\n', { mode: 0o600, flag: 'wx' });
      return purchase;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        const raced = await readPurchase(statePath);
        if (raced) return raced;
      }
      throw error;
    }
  }

  const purchase = await loadOrQuote();
  if (purchase.origin !== origin || purchase.checkout.resource.url !== merchantUrl)
    throw new Error('Use this purchase file with the original merchant and app origin.');

  const id = purchase.id ?? (await api(approvals, 'Authorization', {
    checkout: purchase.checkout, idempotencyKey: purchase.idempotencyKey,
    service: 'Sample merchant dataset', purpose: 'Retrieve the sample provider readings.',
  })).id;
  const approvalUrl = approvals + '/' + id;
  const recorded = { ...purchase, id };
  if (!purchase.id) await savePurchase(statePath, recorded);
  const registerReceipt = (transactionHash: string) =>
    api(approvalUrl + '/receipt', 'Registering the receipt', { transactionHash });

  if (recorded.transactionHash) {
    const settled = await registerReceipt(recorded.transactionHash);
    return recorded.resource === undefined ? settled : { ...settled, resource: recorded.resource };
  }
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const view = await api(approvalUrl, 'Authorization status');
    if (view.id !== id) throw new Error('The authorization ID does not match this purchase.');
    if (view.status === 'settled' && view.transactionHash) return view;
    if (failedStatuses.has(view.status)) throw new Error('Authorization ' + view.status + '.');
    if (view.status === 'awaiting_settlement' && view.payload) {
      const signed = view.payload;
      if (signed.resource?.url !== merchantUrl ||
          JSON.stringify(signed.accepted) !== JSON.stringify(purchase.checkout.requirements))
        throw new Error('The signed checkout does not match the saved quote.');
      const paid = await fetcher(merchantUrl, {
        redirect: 'error', signal: AbortSignal.timeout(25_000),
        headers: { 'PAYMENT-SIGNATURE': encodeX402Header(signed) },
      });
      if (!paid.ok) throw new Error('Merchant settlement is pending or unavailable. Retry with the same purchase file.');
      const receipt = receiptSchema.parse(decodeX402Header(paid.headers.get('PAYMENT-RESPONSE')));
      const paidPurchase = { ...recorded, transactionHash: receipt.transaction };
      const resource = await paid.json().then(value => z.json().parse(value)).catch(async error => {
        await savePurchase(statePath, paidPurchase);
        throw error;
      });
      await savePurchase(statePath, { ...paidPurchase, resource });
      const settled = await registerReceipt(receipt.transaction);
      return { ...settled, resource };
    }
    await sleep(4_000);
  }
  throw new Error('Authorization is still pending. Retry with the same purchase file.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [statePath] = process.argv.slice(2);
  const origin = process.env.SPP_APP_ORIGIN;
  const agentKey = process.env.SPP_AGENT_API_KEY;
  if (!statePath || !origin || !agentKey) {
    console.error('Set SPP_APP_ORIGIN and SPP_AGENT_API_KEY and supply a purchase file path.');
    process.exitCode = 1;
  } else runX402Example({ origin, agentKey, statePath }).then(result => {
    console.log(JSON.stringify(result));
  }).catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'The purchase could not be completed.');
    process.exitCode = 1;
  });
}
