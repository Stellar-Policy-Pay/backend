import { McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import { z } from "zod";
import { amountSchema, hash32, recipientAddress } from "../src/domain.js";
import { ERROR_HELP } from "../src/errors.js";
import { paymentRequestBaseSchema, paymentRequestSchema, validatePaymentRecipientChain } from "../src/payments.js";
import { AgentPayClient, AgentPayClientError } from "./client.js";
import { balanceOutput, chainsOutput, configOutput, errorCatalogEntry, errorHelpOutput, historyOutput, paymentOutput, policyOutput,
  preflightOutput, profileOutput, statsOutput, successOutput } from "./schemas.js";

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
  "agentpay_get_config", "agentpay_get_vault", "agentpay_get_policy", "agentpay_get_balance", "agentpay_get_chains",
  "agentpay_list_recipients", "agentpay_get_stats", "agentpay_check_payment", "agentpay_request_payment",
  "agentpay_payment_status", "agentpay_payment_history", "agentpay_recover_payment", "agentpay_explorer_search",
  "agentpay_explorer_request", "agentpay_explain_error", "agentpay_get_error_catalog",
];

const resourceCatalog = [
  "agentpay://config", "agentpay://vault/profile", "agentpay://vault/policy", "agentpay://vault/stats",
  "agentpay://vault/balance", "agentpay://chains", "agentpay://payments/{id}", "agentpay://errors", "agentpay://schema",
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

  server.registerTool("agentpay_get_balance", {
    title: "Read spendable balance and readiness",
    description: "Read the vault's USDC balance, weekly spend and remaining budget, per-transaction cap, and readiness blockers. Read-only. Use before sizing a request.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(balanceOutput), annotations: remoteRead,
  }, () => result(() => client.balance()));

  server.registerTool("agentpay_get_chains", {
    title: "List supported CCTP destination chains",
    description: "List every Circle CCTP Testnet chain supported for delivery, including the chain slug, CCTP domain, family, and whether cross-chain agent spend is enabled right now. Read-only.",
    inputSchema: z.object({}).strict(),
    outputSchema: successOutput(chainsOutput), annotations: remoteRead,
  }, () => result(async () => ({ chains: (await client.chains()).chains })));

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
    description: "Check recipient/destination allowlisting, Stellar account readiness, CCTP route availability and quote, per-payment/daily/weekly/lifetime budgets, and vault balance before submitting. No funds move. Omit destination_chain to pay on Stellar; set destination_chain and an EVM/Solana/etc. address to deliver USDC cross-chain by CCTP. Run this before agentpay_request_payment so the agent can explain a blocker without creating a failed request.",
    inputSchema: z.strictObject({
      recipient: z.string().trim().min(1).max(200).optional().describe("Recipient address. Omit destination_chain (or set it to stellar) for a Stellar G/C address; otherwise provide the address format for destination_chain."),
      destination_address: z.string().trim().min(1).max(200).optional().describe("Alias for recipient."),
      destination_chain: z.union([z.string().trim().min(1).max(80), z.number().int().nonnegative()]).optional().describe("Optional CCTP destination chain slug or domain, e.g. base-sepolia, ethereum-sepolia, arbitrum-sepolia, solana-devnet, avalanche-fuji. Omit for a Stellar payout."),
      amount: amountSchema.describe("Positive USDC decimal string in whole units, not stroops, with at most seven fractional digits. Example: 0.01 means 0.01 USDC."),
      destination_chain_id: z.union([z.string().trim().min(1).max(80), z.number().int().nonnegative()]).optional().describe("Alias for destination_chain."),
    }),
    outputSchema: successOutput(preflightOutput), annotations: { ...remoteRead, idempotentHint: true },
  }, input => result(() => client.preflight(input)));

  server.registerTool("agentpay_request_payment", {
    title: "Request a governed USDC payment (moves funds)",
    description: "Submit an irreversible Stellar Testnet USDC payment request. USDC is held in the Stellar vault and can be paid on Stellar or bridged by Circle CCTP to a supported destination chain when destination_chain is set. The policy is reviewed by GenLayer and enforced by the Soroban vault. Funds may move after approval; this is not a dry run. Save the exact payload and stable idempotency key before calling. Run agentpay_check_payment first. Service, purpose, and evidence are shared with GenLayer, so redact private personal data.",
    inputSchema: paymentRequestBaseSchema.extend({
      recipient: paymentRequestBaseSchema.shape.recipient.describe("Allowlisted recipient. Stellar G/C when paying on Stellar, or the destination-chain address when destination_chain is set."),
      destination_chain: paymentRequestBaseSchema.shape.destination_chain.describe("Optional CCTP destination chain (slug or domain). Omit or set to stellar for a Stellar payout."),
      amount: paymentRequestBaseSchema.shape.amount.describe("Positive USDC decimal string in whole USDC units, not stroops, with at most seven fractional digits."),
      service: paymentRequestBaseSchema.shape.service.describe("Human-readable merchant or service name, 1-2000 characters."),
      purpose: paymentRequestBaseSchema.shape.purpose.describe("Why this purchase is within the mandate, 1-2000 characters."),
      evidence: paymentRequestBaseSchema.shape.evidence.describe("Optional bounded supporting text, up to 10,000 characters. Redact private invoice and personal details."),
      idempotencyKey: paymentRequestBaseSchema.shape.idempotencyKey.describe("Stable request key, 1-128 characters. Persist it with the exact payload before submitting; retry both unchanged after a timeout or response loss."),
    }).superRefine(validatePaymentRecipientChain),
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
    description: "Read this vault's recent requests, newest first (1-100). To recover an unknown request ID, use agentpay_recover_payment with the original idempotency key instead of minting a new key.",
    inputSchema: z.object({ limit: z.number().int().min(1).max(100).default(20).describe("Maximum recent records to return, 1-100.") }).strict(),
    outputSchema: successOutput(historyOutput), annotations: remoteRead,
  }, ({ limit }) => result(() => client.history(limit)));

  server.registerTool("agentpay_recover_payment", {
    title: "Recover a payment by idempotency key",
    description: "Return the existing payment record for the original idempotency key. Use after a timeout or lost response before attempting any retry. Read-only.",
    inputSchema: z.object({ idempotencyKey: z.string().trim().min(1).max(128).describe("The exact idempotency key used on the original submission.") }).strict(),
    outputSchema: successOutput(paymentOutput), annotations: remoteRead,
  }, ({ idempotencyKey }) => result(() => client.recover(idempotencyKey)));

  server.registerTool("agentpay_explorer_search", {
    title: "Search the public request explorer",
    description: "List recent requests from the public explorer newest first. Shows request ID, verdict, paid state, route, and transaction explorers without exposing policy caps or allowlists. Read-only.",
    inputSchema: z.object({
      limit: z.number().int().min(1).max(100).default(25).describe("Maximum recent records to return, 1-100."),
      query: z.string().trim().max(128).optional().describe("Optional text to match against request ID, service, or purpose."),
    }).strict(),
    outputSchema: successOutput(z.array(z.unknown())), annotations: remoteRead,
  }, ({ limit, query }) => result(() => client.explorerList(limit, query)));

  server.registerTool("agentpay_explorer_request", {
    title: "Inspect one request in the public explorer",
    description: "Read one payment request from the public explorer by request ID: verdict, denial code, paid state, source/destination transactions, and bridge status. Read-only.",
    inputSchema: z.object({ id: z.string().regex(/^0x[0-9a-fA-F]{64}$/).describe("32-byte hexadecimal request ID, including the 0x prefix.") }).strict(),
    outputSchema: successOutput(z.unknown()), annotations: remoteRead,
  }, ({ id }) => result(() => client.explorerGet(id)));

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
    outputSchema: successOutput(z.record(z.string(), errorCatalogEntry)), annotations: readOnly,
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
  server.registerResource("vault-balance", "agentpay://vault/balance", {
    title: "Vault balance and readiness", description: "Balance, weekly budget remaining, per-transaction cap, and readiness blockers.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.balance()));
  server.registerResource("chains", "agentpay://chains", {
    title: "Supported CCTP chains", description: "Circle CCTP Testnet destinations and whether cross-chain spend is enabled.", mimeType: "application/json",
  }, async uri => resourceContent(uri, await client.chains()));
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
      recipient: z.string().describe("Allowlisted recipient address (Stellar unless destination_chain is provided)."),
      destination_chain: z.string().optional().describe("Optional CCTP destination chain slug such as base-sepolia. Omit for Stellar."),
      amount: z.string().describe("USDC amount in whole units."),
      service: z.string().describe("Merchant or service name."),
      purpose: z.string().describe("Why the purchase is within the mandate."),
      evidence: z.string().optional().describe("Optional supporting evidence with secrets and personal data removed."),
    },
  }, args => ({ messages: [{ role: "user", content: { type: "text", text: [
    `Pay ${args.amount} USDC to ${args.recipient}${args.destination_chain ? ` on ${args.destination_chain} via CCTP` : " on Stellar"} for ${args.service}.`,
    "1. Call agentpay_get_policy, agentpay_get_vault, and agentpay_get_balance.",
    `2. Call agentpay_check_payment with recipient${args.destination_chain ? `, destination_chain=${args.destination_chain}` : ""}, and amount. Stop and explain any issues; do not submit if ready=false.`,
    "3. Create one stable idempotencyKey and call agentpay_request_payment exactly once, saving the exact payload.",
    `4. Poll agentpay_payment_status for the returned ID until settled/rejected/failed/expired. For cross-chain transfers, status passes through bridging until the destination mint confirms. Purpose: ${args.purpose}. Evidence: ${args.evidence ?? "none"}.`,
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
