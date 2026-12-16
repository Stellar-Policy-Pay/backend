import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION, InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { AgentPayClient } from "./client.js";
import { createAgentPayServer } from "./tools.js";

const config = {
  network: "stellar:testnet", networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org", usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  usdcContract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  executor: "GBUFSRKHAEYKETRK4LAPLVODSNU4IDZKABF2WBEQJZK7QP7EYYNN3UH3", fullOrbit: { bridge: true, x402: true },
};
const profile = {
  vaultId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4", treasuryId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4",
  agentId: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4", name: "Verification vault", status: "active",
  executor: config.executor, token: config.usdcContract, balance: "10", weeklySpent: "0", totalSpent: "0",
  policy: { version: 1, mandate: "Verification mandate", mandateHash: "0x" + "a".repeat(64), perPayment: "1", weekly: "5", lifetime: "20",
    validUntil: "2099-01-01T00:00:00.000Z", recipients: ["GCUUJNWXPDP2VGFQRHLG32YNI44GEALGATLQLH7ZDHKMQGCIS7RMFSJN"] },
  synchronized: true,
};
const payment = {
  id: "0x" + "b".repeat(64), vaultId: profile.vaultId, treasuryId: profile.vaultId, agentId: profile.vaultId,
  recipient: profile.policy.recipients[0], amount: "0.01", amountUnits: "100000", service: "Verification", purpose: "Schema check",
  policyVersion: 1, status: "settled", decision: "approved", genlayerHash: "0x" + "c".repeat(64), transactionHash: "d".repeat(64),
  createdAt: "2026-12-16T00:00:00.000Z", expiresAt: "2026-12-16T01:00:00.000Z",
};
const fetcher: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  const data = url.pathname === "/api/config" ? config : url.pathname === "/api/v1/profile" ? profile :
    url.pathname === "/api/v1/stats" ? { vaultId: profile.vaultId, totalRequests: 1, byStatus: { settled: 1 }, settledCount: 1,
      settledVolume: "0.01", averageSettled: "0.01", successRate: 100, last30Days: { requests: 1, settledVolume: "0.01" } } :
    url.pathname === "/api/v1/payments/preflight" ? { ready: true, recipient: profile.policy.recipients[0], amount: "0.01", amountUnits: "100000",
      allowlisted: true, recipientReady: true, balance: "10", perPaymentRemaining: "0.99", policyVersion: 1, issues: [] } :
    url.pathname === "/api/v1/payments" ? [payment] : payment;
  return Response.json({ success: true, data });
};

const server = createAgentPayServer(new AgentPayClient("https://stellar-policy-pay.vercel.app", "spp_" + "a".repeat(43), { fetch: fetcher }));
const [peer, endpoint] = InMemoryTransport.createLinkedPair();
let sequence = 0;
function request(method: string, params?: Record<string, unknown>) {
  const id = ++sequence;
  return new Promise<JSONRPCMessage>((resolve, reject) => {
    peer.onmessage = reply => { if ("id" in reply && reply.id === id) resolve(reply); };
    peer.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
  });
}

await peer.start();
await server.connect(endpoint);
try {
  await request("initialize", { protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "verify", version: "1" } });
  await peer.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  const tools = await request("tools/list") as unknown as { result: { tools: Array<{ name: string }> } };
  const resources = await request("resources/list") as unknown as { result: { resources: Array<{ uri: string }> } };
  const templates = await request("resources/templates/list") as unknown as { result: { resourceTemplates: Array<{ uriTemplate: string }> } };
  const prompts = await request("prompts/list") as unknown as { result: { prompts: Array<{ name: string }> } };
  const names = tools.result.tools.map(tool => tool.name);
  const expected = ["agentpay_get_config", "agentpay_get_vault", "agentpay_get_policy", "agentpay_list_recipients", "agentpay_get_stats",
    "agentpay_check_payment", "agentpay_request_payment", "agentpay_payment_status", "agentpay_payment_history",
    "agentpay_explain_error", "agentpay_get_error_catalog"];
  for (const name of expected) if (!names.includes(name)) throw new Error(`Missing tool ${name}`);
  if (resources.result.resources.length < 6) throw new Error("Expected at least six static resources");
  if (!templates.result.resourceTemplates.some(template => template.uriTemplate === "agentpay://payments/{id}"))
    throw new Error("Missing payment resource template");
  if (prompts.result.prompts.length < 4) throw new Error("Expected at least four prompts");
  const explained = await request("tools/call", { name: "agentpay_explain_error", arguments: { code: "RECIPIENT_TRUSTLINE_MISSING" } }) as unknown as { result: { structuredContent: { success: boolean; data: { recovery: string } } } };
  if (!explained.result.structuredContent.success || !explained.result.structuredContent.data.recovery.includes("trustline"))
    throw new Error("Error explanation tool returned an unexpected payload");
  const preflight = await request("tools/call", { name: "agentpay_check_payment", arguments: { recipient: profile.policy.recipients[0], amount: "0.01" } }) as unknown as { result: { structuredContent: { success: boolean } } };
  if (!preflight.result.structuredContent.success) throw new Error("Preflight tool failed");
  console.log(JSON.stringify({ tools: names.length, resources: resources.result.resources.length,
    resourceTemplates: templates.result.resourceTemplates.length, prompts: prompts.result.prompts.length, verified: true }, null, 2));
} finally {
  await server.close();
  await peer.close();
}
