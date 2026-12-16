import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { amountSchema, hash32, recipientAddress } from "../src/domain.js";
import { ERROR_HELP } from "../src/errors.js";
import { paymentRequestSchema } from "../src/payments.js";
import { AgentPayClient, AgentPayClientError } from "./client.js";
import { configOutput, errorHelpOutput, historyOutput, paymentOutput, policyOutput, preflightOutput, profileOutput, statsOutput, successOutput } from "./schemas.js";

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const remoteRead = { ...readOnly, openWorldHint: true };
const resourceContent = (uri: URL, value: unknown) => ({
  contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(value, null, 2) }],
});

async function result<T>(action: () => Promise<T>) {
  try {
    const output = { success: true as const, data: await action() };
    return { content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output };
  } catch (error) {
    const safe = error instanceof AgentPayClientError
      ? { code: error.code, message: error.message, ...(error.httpStatus === undefined ? {} : { httpStatus: error.httpStatus }) }
      : { code: "TOOL_FAILED", message: "The tool could not complete. Check payment status before retrying a submission." };
    const output = { success: false as const, error: safe };
    return { isError: true, content: [{ type: "text" as const, text: JSON.stringify(output) }], structuredContent: output };
  }
}

const toolCatalog = [
  "agentpay_get_config", "agentpay_get_vault", "agentpay_get_policy", "agentpay_list_recipients", "agentpay_get_stats",
  "agentpay_check_payment", "agentpay_request_payment", "agentpay_payment_status", "agentpay_payment_history",
  "agentpay_explain_error", "agentpay_get_error_catalog",
];

const resourceCatalog = [
  "agentpay://config", "agentpay://vault/profile", "agentpay://vault/policy", "agentpay://vault/stats",
  "agentpay://payments/{id}", "agentpay://errors", "agentpay://schema",
];

export function createAgentPayServer(client: AgentPayClient) {
  const server = new McpServer({ name: "stellar-policy-pay", version: "0.2.0" }, { maxToolInputElements: 32 });

  server.registerTool("agentpay_get_config", {
    title: "Read public network configuration",
    description: "Read the public Stellar Testnet network, USDC contract, executor, and enabled feature flags. This does not expose secrets and has no side effects.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(configOutput), annotations: remoteRead,
  }, () => result(() => client.config()));

  server.registerTool("agentpay_get_vault", {
    title: "Read vault profile",
    description: "Read this API key's vault identity, balance, spending totals, policy summary, and policy synchronization state. Read-only.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(profileOutput), annotations: remoteRead,
  }, () => result(() => client.profile()));

  server.registerTool("agentpay_get_policy", {
    title: "Read spending policy",
    description: "Read the authoritative policy summary: mandate hash, per-payment/daily/weekly/lifetime limits, expiry, and allowlisted recipients. Use this before requesting a payment.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(policyOutput), annotations: remoteRead,
  }, () => result(() => client.policy()));

  server.registerTool("agentpay_list_recipients", {
    title: "List allowed recipients",
    description: "List the Stellar G/C addresses currently allowlisted by the vault mandate. A recipient present here still needs a USDC trustline if it is a G-account.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(z.array(recipientAddress)), annotations: remoteRead,
  }, () => result(async () => (await client.policy()).recipients));

  server.registerTool("agentpay_get_stats", {
    title: "Read request statistics",
    description: "Read aggregate request counts, settlement volume, success rate, and last-30-day activity for this vault. Read-only.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(statsOutput), annotations: remoteRead,
  }, () => result(() => client.stats()));

  server.registerTool("agentpay_check_payment", {
    title: "Preflight a payment (recommended)",
    description: "Check recipient allowlisting, Stellar account existence, Circle USDC trustline, per-payment/daily/weekly/lifetime budgets, and vault balance before submitting. No funds move. Run this before agentpay_request_payment so the agent can explain a blocker without creating a failed request.",
    inputSchema: z.strictObject({
      recipient: recipientAddress.describe("Stellar G-account recipient or Soroban C-address. For G-accounts the account must exist and have a Circle USDC trustline."),
      amount: amountSchema.describe("Positive USDC decimal string in whole units, not stroops, with at most seven fractional digits. Example: 0.01 means 0.01 USDC."),
    }),
    outputSchema: successOutput(preflightOutput), annotations: { ...remoteRead, idempotentHint: true },
  }, input => result(() => client.preflight(input)));

  server.registerTool("agentpay_request_payment", {
    title: "Request a governed USDC payment (moves funds)",
    description: "Submit an irreversible Stellar Testnet USDC payment request. The policy is reviewed by GenLayer and enforced by the Soroban vault. Funds may move after approval; this is not a dry run. Save the exact payload and stable idempotency key before calling. Run agentpay_check_payment first. Service, purpose, and evidence are shared with GenLayer, so redact private personal data.",
    inputSchema: paymentRequestSchema.extend({
      recipient: paymentRequestSchema.shape.recipient.describe("Allowlisted Stellar G-account or C-address chosen by the owner for this purchase."),
      amount: paymentRequestSchema.shape.amount.describe("Positive USDC decimal string in whole USDC units, not stroops, with at most seven fractional digits."),
      service: paymentRequestSchema.shape.service.describe("Human-readable merchant or service name, 1-2000 characters."),
      purpose: paymentRequestSchema.shape.purpose.describe("Why this purchase is within the mandate, 1-2000 characters."),
      evidence: paymentRequestSchema.shape.evidence.describe("Optional bounded supporting text, up to 10,000 characters. Redact private invoice and personal details."),
      idempotencyKey: paymentRequestSchema.shape.idempotencyKey.describe("Stable request key, 1-128 characters. Persist it with the exact payload before submitting; retry both unchanged after a timeout or response loss."),
    }),
    outputSchema: successOutput(paymentOutput),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
  }, input => result(() => client.requestPayment(input)));

  server.registerTool("agentpay_payment_status", {
    title: "Read payment status",
    description: "Read a payment by ID. Status is authoritative. A failed/executing/settled payment may already have a transaction hash; reconcile the receipt before resubmitting. Poll rather than creating a new request.",
    inputSchema: z.object({ id: z.string().regex(/^0x[0-9a-fA-F]{64}$/).describe("32-byte hexadecimal payment request ID, including the 0x prefix.") }).strict(),
    outputSchema: successOutput(paymentOutput), annotations: remoteRead,
  }, ({ id }) => result(() => client.payment(id)));

  server.registerTool("agentpay_payment_history", {
    title: "Read payment history",
    description: "Read this vault's recent requests, newest first. There is no idempotency-key search endpoint. If an original ID is unknown, retry only the exact saved payload/key rather than minting a new key.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20).describe("Maximum recent records to return, 1-100.") }).strict(),
    outputSchema: successOutput(historyOutput), annotations: remoteRead,
  }, ({ limit }) => result(() => client.history(limit)));

  server.registerTool("agentpay_explain_error", {
    title: "Explain an error code",
    description: "Return the HTTP status, meaning, and recovery action for any Stellar Policy Pay error code. Use this before retrying an unfamiliar failure.",
    inputSchema: z.object({ code: z.string().regex(/^[A-Z][A-Z0-9_]{1,60}$/).describe("Uppercase error code returned by the API or MCP tool, for example RECIPIENT_TRUSTLINE_MISSING.") }).strict(),
    outputSchema: successOutput(errorHelpOutput), annotations: readOnly,
  }, ({ code }) => result(async () => client.explainError(code)));

  server.registerTool("agentpay_get_error_catalog", {
    title: "Read the error catalog",
    description: "Return every documented error code with its status, meaning, and recovery action. Useful for planning recovery before an error occurs.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(z.record(z.string(), errorHelpOutput)), annotations: readOnly,
  }, () => result(async () => ERROR_HELP));

  server.registerResource("config", "agentpay://config", {
    title: "Public network configuration", description: "Stellar Testnet network, USDC contract, executor, and feature flags.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.config()));
  server.registerResource("vault-profile", "agentpay://vault/profile", {
    title: "Vault profile", description: "Identity, balance, spend totals, and policy synchronization for this vault.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.profile()));
  server.registerResource("vault-policy", "agentpay://vault/policy", {
    title: "Active spending policy", description: "Authoritative mandate, limits, expiry, and allowlisted recipients.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.policy()));
  server.registerResource("vault-stats", "agentpay://vault/stats", {
    title: "Vault request statistics", description: "Aggregate request, settlement, success-rate, and 30-day statistics.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.stats()));
  server.registerResource("error-catalog", "agentpay://errors", {
    title: "Error catalog", description: "All documented error codes and recovery actions.", mimeType: "application/json",
  }, async uri => resourceContent(uri, ERROR_HELP));
  server.registerResource("schema", "agentpay://schema", {
    title: "MCP surface schema", description: "Registered tools, resources, and prompt names.", mimeType: "application/json",
  }, async uri => resourceContent(uri, { tools: toolCatalog, resources: resourceCatalog, prompts: ["pay_invoice", "reconcile_payment", "review_spending", "explain_failure"] }));
  server.registerResource("payment", new ResourceTemplate("agentpay://payments/{id}", { list: undefined }), {
    title: "Payment record", description: "Read one payment by its 32-byte hexadecimal request ID.", mimeType: "application/json",
  }, async (uri, variables) => {
    const id = String(variables.id ?? "");
    if (!/^0x[0-9a-fA-F]{64}$/.test(id)) throw new Error("Payment resource IDs must be 0x-prefixed 32-byte hex.");
    return resourceContent(uri, await client.payment(id));
  });

  server.registerPrompt("pay_invoice", {
    title: "Pay an invoice safely", description: "Run preflight, submit one idempotent payment, and poll to a terminal state.",
    argsSchema: {
      recipient: z.string().describe("Allowlisted Stellar recipient address."),
      amount: z.string().describe("USDC amount in whole units."),
      service: z.string().describe("Merchant or service name."),
      purpose: z.string().describe("Why the purchase is within the mandate."),
      evidence: z.string().optional().describe("Optional supporting evidence with secrets and personal data removed."),
    },
  }, args => ({ messages: [{ role: "user", content: { type: "text", text: [
    `Pay ${args.amount} USDC to ${args.recipient} for ${args.service}.`,
    "1. Call agentpay_get_policy and agentpay_get_vault.",
    "2. Call agentpay_check_payment with recipient and amount. Stop and explain any issues; do not submit if ready=false.",
    "3. Create one stable idempotencyKey and call agentpay_request_payment exactly once, saving the exact payload.",
    `4. Poll agentpay_payment_status for the returned ID until settled/rejected/failed/expired. Purpose: ${args.purpose}. Evidence: ${args.evidence ?? "none"}.`,
  ].join("\n") } }] }));

  server.registerPrompt("reconcile_payment", {
    title: "Reconcile a payment", description: "Determine whether an uncertain payment moved funds before resubmitting.",
    argsSchema: { payment_id: z.string().describe("The 0x-prefixed payment request ID."), idempotency_key: z.string().optional().describe("The original idempotency key if known.") },
  }, args => ({ messages: [{ role: "user", content: { type: "text", text: [
    `Reconcile payment ${args.payment_id}.`,
    "Call agentpay_payment_status. If settled, verify the transaction hash and do not resubmit. If failed or verification_failed, read the reason and transaction hash; do not retry until the failure is understood. If pending, keep polling. Never mint a new idempotency key to test whether a payment happened.",
    args.idempotency_key ? `Original idempotency key: ${args.idempotency_key}.` : "",
  ].filter(Boolean).join("\n") } }] }));

  server.registerPrompt("review_spending", {
    title: "Review spending authority", description: "Summarize policy, balance, and recent request outcomes before making a purchase.",
    argsSchema: {},
  }, () => ({ messages: [{ role: "user", content: { type: "text", text:
    "Call agentpay_get_vault, agentpay_get_policy, and agentpay_get_stats. Summarize remaining per-payment/daily/weekly/lifetime authority, active status, allowlisted recipients, settlement volume, and failure rate. Recommend the smallest safe next action." } }] }));

  server.registerPrompt("explain_failure", {
    title: "Explain a failure", description: "Translate an API error code into a safe recovery plan.",
    argsSchema: { code: z.string().describe("The uppercase error code.") },
  }, args => ({ messages: [{ role: "user", content: { type: "text", text:
    `Call agentpay_explain_error for ${args.code}, then explain the meaning and exact recovery step to the user. If the code concerns a payment write, read the original payment status before retrying.` } }] }));

  return server;
}
