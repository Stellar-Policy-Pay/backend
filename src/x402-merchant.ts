import { Address, scValToNative, Transaction } from '@stellar/stellar-sdk';
import { z } from 'zod';
import { NETWORK, NETWORK_PASSPHRASE, recipientAddress, USDC_CONTRACT } from './domain.js';
import {
  decodeX402Header, encodeX402Header, x402CheckoutSchema, x402PayloadSchema, type X402Checkout, type X402PaymentPayload,
} from './x402.js';
import type { X402RecoveredReceipt } from './x402-recovery.js';

export const X402_DATA_PATH = '/api/demo/x402/data';
const FACILITATOR = 'https://channels.openzeppelin.com/x402/testnet';
const RECEIPT_CACHE_LIMIT = 256;
const RECEIPT_CACHE_MS = 15 * 60 * 1000;
const MAX_IN_FLIGHT = 8;
const MAX_FACILITATOR_BODY = 32_768;

const verificationSchema = z.object({ isValid: z.boolean(), payer: recipientAddress.optional() });
const receiptSchema = z.object({
  success: z.literal(true),
  payer: recipientAddress,
  transaction: z.string().regex(/^[0-9a-f]{64}$/i).transform(hash => hash.toLowerCase()),
  network: z.literal(NETWORK),
});
type Receipt = z.infer<typeof receiptSchema>;

const data = {
  dataset: 'Stellar Policy Pay provider sample',
  kind: 'example',
  records: [
    { item: 'Weather station sample', units: 'celsius', value: 24 },
    { item: 'Wind sensor sample', units: 'meters_per_second', value: 3.2 },
  ],
};

function payout(payment: X402PaymentPayload, quote: X402Checkout) {
  if (payment.resource && payment.resource.url !== quote.resource.url) return undefined;
  if (JSON.stringify(payment.accepted) !== JSON.stringify(quote.requirements)) return undefined;
  try {
    const transaction = new Transaction(payment.payload.transaction, NETWORK_PASSPHRASE);
    const [operation] = transaction.operations;
    if (transaction.signatures.length || transaction.operations.length !== 1 ||
        operation?.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeInvokeContract') return undefined;
    const { args, contractAddress, functionName } = operation.func.value;
    const [from, to, amount] = args;
    if (args.length !== 3 || !from || !to || amount?.type !== 'scvI128' ||
        Address.fromScAddress(contractAddress).toString() !== quote.requirements.asset ||
        functionName.toString() !== 'transfer' ||
        Address.fromScVal(to).toString() !== quote.requirements.payTo ||
        scValToNative(amount) !== BigInt(quote.requirements.amount)) return undefined;
    const payer = recipientAddress.safeParse(Address.fromScVal(from).toString());
    if (!payer.success) return undefined;
    return { payer: payer.data, key: Buffer.from(transaction.hash()).toString('hex') };
  } catch {
    return undefined;
  }
}

async function facilitatorResponse(response: Response): Promise<unknown> {
  if (!response.ok || !response.body || Number(response.headers.get('content-length')) > MAX_FACILITATOR_BODY) {
    void response.body?.cancel().catch(() => {});
    throw new Error('Facilitator response unavailable.');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_FACILITATOR_BODY) {
      void reader.cancel().catch(() => {});
      throw new Error('Facilitator response exceeds the limit.');
    }
    chunks.push(value);
  }
  return JSON.parse(Buffer.concat(chunks, size).toString('utf8')) as unknown;
}

type MerchantOptions = {
  appOrigin: string;
  recipient: string;
  facilitatorApiKey?: string;
  fetch?: typeof fetch;
  recoverReceipt?: (transaction: string) => Promise<X402RecoveredReceipt | undefined>;
};

function response(body: unknown, status: number, headers?: Record<string, string>) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store', ...headers } });
}

export function createX402Merchant({ appOrigin, recipient, facilitatorApiKey, fetch: fetcher = fetch, recoverReceipt }: MerchantOptions) {
  const { resource, requirements } = x402CheckoutSchema.parse({
    resource: { url: new URL(X402_DATA_PATH, appOrigin).href, description: 'Sample data for a Stellar x402 checkout', mimeType: 'application/json' },
    requirements: {
      scheme: 'exact', network: NETWORK, asset: USDC_CONTRACT, payTo: recipient, amount: '100000',
      maxTimeoutSeconds: 300, extra: { areFeesSponsored: true },
    },
  });
  const quote = { resource, requirements };
  const completed = new Map<string, { receipt: Receipt; expiresAt: number }>();
  const inFlight = new Map<string, Promise<Receipt | undefined>>();
  const paymentRequired = () => response({ error: 'Payment required.' }, 402, {
    'PAYMENT-REQUIRED': encodeX402Header({ x402Version: 2, resource, accepts: [requirements] }),
  });
  const unavailable = () => response({ error: 'Payment settlement is unavailable. Retry the same authorization.' }, 503);

  async function facilitator(method: 'verify' | 'settle', paymentPayload: X402PaymentPayload) {
    return facilitatorResponse(await fetcher(FACILITATOR + '/' + method, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
      headers: { 'content-type': 'application/json', accept: 'application/json', authorization: 'Bearer ' + facilitatorApiKey },
      body: JSON.stringify({ x402Version: 2, paymentPayload, paymentRequirements: requirements }),
    }));
  }

  async function settle(payment: X402PaymentPayload, payer: string) {
    const verified = verificationSchema.parse(await facilitator('verify', payment));
    if (!verified.isValid) return undefined;
    if (verified.payer !== payer) throw new Error('Facilitator payer mismatch.');
    const receipt = receiptSchema.parse(await facilitator('settle', payment));
    if (receipt.payer !== payer) throw new Error('Facilitator receipt does not match the payer.');
    return receipt;
  }

  async function findReceipt(payment: X402PaymentPayload, payer: string): Promise<Receipt | undefined> {
    let failure: unknown;
    try {
      const receipt = await settle(payment, payer);
      if (receipt) return receipt;
    } catch (error) { failure = error; }
    const recovered = await recoverReceipt?.(payment.payload.transaction);
    if (recovered?.payer === payer) return { success: true, payer, transaction: recovered.transactionHash, network: NETWORK };
    if (failure) throw failure;
  }

  function deliver(receipt: Receipt) {
    return response(data, 200, { 'PAYMENT-RESPONSE': encodeX402Header(receipt) });
  }

  return async (request: Request): Promise<Response> => {
    if (request.method !== 'GET') return response({ error: 'Use GET.' }, 405, { allow: 'GET' });
    const payment = x402PayloadSchema.safeParse(decodeX402Header(request.headers.get('PAYMENT-SIGNATURE')));
    if (!payment.success) return paymentRequired();
    const intent = payout(payment.data, quote);
    if (!intent) return paymentRequired();
    if (!facilitatorApiKey) return unavailable();

    const prior = completed.get(intent.key);
    if (prior && prior.expiresAt > Date.now()) return deliver(prior.receipt);
    completed.delete(intent.key);
    let queued = inFlight.get(intent.key);
    if (!queued) {
      if (inFlight.size >= MAX_IN_FLIGHT) return unavailable();
      queued = findReceipt(payment.data, intent.payer).then(receipt => {
        if (receipt) {
          if (completed.size >= RECEIPT_CACHE_LIMIT) completed.delete(completed.keys().next().value!);
          completed.set(intent.key, { receipt, expiresAt: Date.now() + RECEIPT_CACHE_MS });
        }
        return receipt;
      }).finally(() => { inFlight.delete(intent.key); });
      inFlight.set(intent.key, queued);
    }

    try {
      const receipt = await queued;
      return receipt ? deliver(receipt) : paymentRequired();
    } catch {
      return unavailable();
    }
  };
}
