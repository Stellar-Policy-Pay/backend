import { paymentRequestSchema } from "../src/payments.js";
import { z } from "zod";
import { amountSchema, recipientAddress } from "../src/domain.js";
import { ERROR_HELP, explainError } from "../src/errors.js";
import { balanceOutput, chainsOutput, configOutput, paymentOutput, preflightOutput, profileOutput,
  safePolicyOutput, statsOutput } from "./schemas.js";

export class AgentPayClientError extends Error {
  constructor(public readonly code: string, message: string, public readonly httpStatus?: number) {
    super(message);
    this.name = "AgentPayClientError";
  }
}
interface ClientOptions { fetch?: typeof globalThis.fetch; now?: () => number }
const MAX_RESPONSE_BYTES = 1_500_000;
const REQUEST_ID = /^0x[0-9a-fA-F]{64}$/;

function isTimeout(error: unknown) {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}
const timeoutError = () => new AgentPayClientError("REQUEST_TIMEOUT", "AgentPay exceeded the 15-second request deadline. Retrieve the original request status or retry only its exact saved payload/key; a timeout does not establish failed payment.");

function validateOrigin(value: string): string {
  let url: URL;
  try { url = new URL(value); } catch { throw new AgentPayClientError("CONFIGURATION_REQUIRED", "Set AGENTPAY_BASE_URL to the app's HTTPS origin."); }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:")) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new AgentPayClientError("CONFIGURATION_REQUIRED", "Use an HTTPS origin without credentials, a path, or query parameters. Local development may use loopback HTTP.");
  }
  return url.origin;
}
async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid response.");
  let size = 0;
  let text = "";
  const decoder = new TextDecoder();
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new AgentPayClientError("RESPONSE_TOO_LARGE", "AgentPay response exceeds the local size limit.");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
    text += decoder.decode();
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof AgentPayClientError) throw error;
    if (isTimeout(error)) throw timeoutError();
    throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid response.");
  } finally { reader.releaseLock(); }
}
function failure(response: Response, payload: unknown): AgentPayClientError {
  const candidate = payload && typeof payload === "object" && "error" in payload ? (payload as {error?: {code?: unknown}}).error?.code : undefined;
  const code = typeof candidate === "string" && /^[A-Z_]{2,60}$/.test(candidate) ? candidate : "REQUEST_FAILED";
  const help = ERROR_HELP[code];
  if (help) return new AgentPayClientError(code, `${help.meaning} ${help.recovery}`, response.status);
  const messages: Record<number, string> = {
    401: "Agent credential is invalid, expired, or revoked.",
    403: "The agent does not have authority for this action.",
    404: "The requested payment was not found.",
    409: "The request conflicts with existing state. Check the original request with the owner before retrying.",
    429: "AgentPay rate limit reached. Wait before retrying.",
    503: "AgentPay is temporarily unavailable. Retrieve payment status before retrying a submission.",
  };
  return new AgentPayClientError(code, messages[response.status] ?? "AgentPay rejected the request. Check the submitted fields and ask the owner to confirm spending authority.", response.status);
}

function paymentResult(value: unknown) {
  try {
    const record = paymentOutput.parse(value);
    if (record.status === "settled" && (!record.genlayerHash || !record.transactionHash)) {
      throw new Error("Settlement references are missing.");
    }
    return record;
  }
  catch { throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid payment record. Check the original request with the owner."); }
}
export class AgentPayClient {
  private readonly origin: string;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly now: () => number;
  private calls: readonly number[] = [];
  constructor(baseUrl: string, private readonly apiKey: string, options: ClientOptions = {}) {
    this.origin = validateOrigin(baseUrl);
    if (!/^spp_(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.test(apiKey)) throw new AgentPayClientError("CONFIGURATION_REQUIRED", "Set AGENTPAY_API_KEY to an agent-scoped credential issued by the owner.");
    this.fetcher = options.fetch ?? globalThis.fetch;
    this.now = options.now ?? Date.now;
  }
  private async call(path: string, body?: unknown): Promise<unknown> {
    const now = this.now();
    const recent = this.calls.filter(time => time > now - 60_000);
    if (recent.length >= 60) throw new AgentPayClientError("RATE_LIMITED", "Too many local tool calls. Wait a minute before retrying.");
    this.calls = [...recent, now];
    let response: Response;
    try {
      response = await this.fetcher(this.origin + path, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json", Accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (error) {
      if (isTimeout(error)) throw timeoutError();
      throw new AgentPayClientError("NETWORK_UNAVAILABLE", "AgentPay could not be reached. Retrieve payment status before retrying a submission.");
    }
    const payload = await boundedJson(response);
    if (!response.ok) throw failure(response, payload);
    if (!payload || typeof payload !== "object" || !("success" in payload) || payload.success !== true || !("data" in payload)) {
      throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid response.");
    }
    return payload.data;
  }
  async payment(id: string) {
    if (!REQUEST_ID.test(id)) throw new AgentPayClientError("INVALID_REQUEST", "Use the 32-byte hexadecimal payment request ID.");
    return paymentResult(await this.call("/api/v1/payments/" + id));
  }
  async requestPayment(input: unknown) {
    const result = paymentRequestSchema.safeParse(input);
    if (!result.success) throw new AgentPayClientError("INVALID_REQUEST", "Use a valid recipient for the selected chain, positive USDC amount, service, purpose, and a stable idempotency key.");
    return paymentResult(await this.call("/api/v1/payments", result.data));
  }
  async spend(input: unknown) {
    const result = paymentRequestSchema.safeParse(input);
    if (!result.success) throw new AgentPayClientError("INVALID_REQUEST", "Use a valid recipient for the selected chain, positive USDC amount, service, purpose, and a stable idempotency key.");
    return paymentResult(await this.call("/api/v1/spend", result.data));
  }
  async recover(idempotencyKey: string) {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim() || idempotencyKey.length > 128)
      throw new AgentPayClientError("INVALID_REQUEST", "Provide the original idempotency key (1-128 characters).");
    return paymentResult(await this.call("/api/v1/requests/recover", { idempotencyKey }));
  }
  async history(limit = 20) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentPayClientError("INVALID_REQUEST", "History limit must be between 1 and 100.");
    const data = await this.call("/api/v1/payments?limit=" + limit);
    if (!Array.isArray(data)) throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid response.");
    return data.slice(0, limit).map(paymentResult);
  }
  async profile() {
    return profileOutput.parse(await this.call("/api/v1/profile"));
  }
  async policy() {
    return (await this.profile()).policy;
  }
  async safePolicy() {
    return safePolicyOutput.parse(await this.call("/api/v1/policy"));
  }
  async balance() {
    return balanceOutput.parse(await this.call("/api/v1/balance"));
  }
  async chains() {
    return chainsOutput.parse(await this.call("/api/v1/chains"));
  }
  async stats() {
    return statsOutput.parse(await this.call("/api/v1/stats"));
  }
  async preflight(input: unknown) {
    const parsed = preflightSchema.safeParse(input);
    if (!parsed.success) throw new AgentPayClientError("INVALID_REQUEST", "Provide a recipient, optional destination chain, and a positive USDC amount with at most seven decimals.");
    return preflightOutput.parse(await this.call("/api/v1/payments/preflight", parsed.data));
  }
  async explorerList(limit = 50, query?: string) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new AgentPayClientError("INVALID_REQUEST", "Explorer limit must be between 1 and 100.");
    const suffix = query ? "&q=" + encodeURIComponent(query) : "";
    const data = await this.call("/api/explorer/requests?limit=" + limit + suffix);
    if (!Array.isArray(data)) throw new AgentPayClientError("INVALID_RESPONSE", "AgentPay returned an invalid explorer response.");
    return data;
  }
  async explorerGet(id: string) {
    if (!REQUEST_ID.test(id)) throw new AgentPayClientError("INVALID_REQUEST", "Use the 32-byte hexadecimal request ID.");
    return this.call("/api/explorer/requests/" + id);
  }
  async config() {
    return configOutput.parse(await this.call("/api/config"));
  }
  explainError(code: string) {
    return explainError(code);
  }
}

const recipientText = z.string().trim().min(1).max(200);
const optionalChain = z.union([z.string().trim().min(1).max(80), z.number().int().nonnegative()]).optional();
const preflightSchema = z.strictObject({
  recipient: recipientText.optional(),
  destination_address: recipientText.optional(),
  destinationAddress: recipientText.optional(),
  amount: amountSchema,
  destination_chain: optionalChain,
  destination_chain_id: optionalChain,
  destinationChainId: optionalChain,
}).superRefine((value, ctx) => {
  const recipient = value.recipient ?? value.destination_address ?? value.destinationAddress;
  if (!recipient) ctx.addIssue({ code: "custom", path: ["recipient"], message: "A recipient or destination address is required." });
  const chain = value.destination_chain ?? value.destination_chain_id ?? value.destinationChainId;
  if (recipient && (chain === undefined || (typeof chain === "string" && chain.trim().toLowerCase() === "stellar")) &&
      !recipientAddress.safeParse(recipient).success)
    ctx.addIssue({ code: "custom", path: ["recipient"], message: "Enter a Stellar G or C address when paying on Stellar." });
});
