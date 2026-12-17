import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION, InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { AgentPayClient } from "../mcp/client.js";
import { createAgentPayServer } from "../mcp/tools.js";

const recipient = "GCUUJNWXPDP2VGFQRHLG32YNI44GEALGATLQLH7ZDHKMQGCIS7RMFSJN";
const vaultId = "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAABSC4";
const paymentId = "0x" + "b".repeat(64);
const apiKey = "spp_" + "a".repeat(43);

const config = {
  network: "stellar:testnet", networkPassphrase: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org", usdcIssuer: "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5",
  usdcContract: "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
  executor: "GBUFSRKHAEYKETRK4LAPLVODSNU4IDZKABF2WBEQJZK7QP7EYYNN3UH3", fullOrbit: { bridge: true, x402: true },
};
const policy = {
  version: 1, mandate: "Approved services", mandateHash: "0x" + "a".repeat(64),
  perPayment: "1", weekly: "5", lifetime: "20", validUntil: "2099-01-01T00:00:00.000Z", recipients: [recipient],
};
const profile = {
  vaultId, treasuryId: vaultId, agentId: vaultId, name: "Agent vault", status: "active",
  executor: config.executor, token: config.usdcContract, balance: "10", weeklySpent: "0", totalSpent: "0",
  policy, synchronized: true, keyBinding: { type: "signed", policyVersion: 1, issuedAt: 1_700_000_000, expiresAt: 1_800_000_000 },
};
const balance = {
  vaultId, settlementChain: "stellar:testnet", token: config.usdcContract, tokenSymbol: "USDC",
  balance: "10", balanceUnits: "100000000", weeklySpent: "0", weeklyCap: "5", weeklyRemaining: "5",
  perTransactionCap: "1", policyVersion: 1, readyToSpend: true, blockers: [],
};
const chains = { chains: [{ domain: 6, chain: "base-sepolia", label: "Base Sepolia", family: "evm", spendEnabled: true }] };
const stats = {
  vaultId, totalRequests: 1, byStatus: { settled: 1 }, settledCount: 1, settledVolume: "0.01",
  averageSettled: "0.01", successRate: 100, last30Days: { requests: 1, settledVolume: "0.01" },
};
const preflight = {
  ready: true, recipient, amount: "0.01", amountUnits: "100000", allowlisted: true, recipientReady: true,
  balance: "10", perPaymentRemaining: "0.99", policyVersion: 1, issues: [],
};
const payment = {
  id: paymentId, vaultId, treasuryId: vaultId, agentId: vaultId, recipient, amount: "0.01", amountUnits: "100000",
  service: "Verification", purpose: "Schema check", policyVersion: 1, status: "settled", decision: "approved",
  genlayerHash: "0x" + "c".repeat(64), transactionHash: "d".repeat(64),
  createdAt: "2026-12-16T00:00:00.000Z", expiresAt: "2026-12-16T01:00:00.000Z", paid: true,
};
const purchase = { recipient, amount: "0.01", service: "Verification", purpose: "Schema check", idempotencyKey: "surface-001" };

function fetcherFor(routes: (url: URL, method: string) => unknown) {
  return vi.fn<typeof fetch>(async (input, init) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const data = routes(url, method);
    if (data === undefined) return Response.json({ success: false, error: { code: "NOT_FOUND", message: "Not found" } }, { status: 404 });
    return Response.json({ success: true, data });
  });
}

function defaultRoutes(url: URL, method: string): unknown {
  if (url.pathname === "/api/config") return config;
  if (url.pathname === "/api/v1/profile") return profile;
  if (url.pathname === "/api/v1/balance") return balance;
  if (url.pathname === "/api/v1/chains") return chains;
  if (url.pathname === "/api/v1/stats") return stats;
  if (url.pathname === "/api/v1/payments/preflight") return preflight;
  if (url.pathname === "/api/v1/requests/recover") return payment;
  if (url.pathname === "/api/explorer/requests") return [payment];
  if (url.pathname.startsWith("/api/explorer/requests/")) return payment;
  if (url.pathname === "/api/v1/payments") return method === "GET" ? [payment] : payment;
  if (url.pathname.startsWith("/api/v1/payments/")) return payment;
  return undefined;
}

async function withServer(fetcher: typeof fetch, run: (request: (method: string, params?: Record<string, unknown>) => Promise<JSONRPCMessage>) => Promise<void>) {
  const server = createAgentPayServer(new AgentPayClient("https://stellar-policy-pay.vercel.app", apiKey, { fetch: fetcher }));
  const [peer, endpoint] = InMemoryTransport.createLinkedPair();
  let sequence = 0;
  const request = (method: string, params?: Record<string, unknown>) => {
    const id = ++sequence;
    return new Promise<JSONRPCMessage>((resolve, reject) => {
      peer.onmessage = reply => { if ("id" in reply && reply.id === id) resolve(reply); };
      peer.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
    });
  };
  await peer.start();
  await server.connect(endpoint);
  try {
    await request("initialize", { protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "surface-test", version: "1" } });
    await peer.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    await run(request);
  } finally {
    await server.close();
    await peer.close();
  }
}

describe("the complete MCP surface", () => {
  it("registers and executes every tool, resource, and prompt", async () => {
    const fetcher = fetcherFor(defaultRoutes);
    await withServer(fetcher, async request => {
      const tools = await request("tools/list") as unknown as { result: { tools: Array<{ name: string }> } };
      expect(tools.result.tools).toHaveLength(16);

      const call = async (name: string, args: Record<string, unknown> = {}) =>
        await request("tools/call", { name, arguments: args }) as unknown as { result: { structuredContent: { success: boolean; data?: unknown; error?: { code: string } }; isError?: boolean } };

      expect((await call("agentpay_get_config")).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_get_vault")).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_get_policy")).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_get_balance")).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_get_chains")).result.structuredContent.data).toMatchObject({ chains: [{ chain: "base-sepolia" }] });
      expect((await call("agentpay_list_recipients")).result.structuredContent.data).toEqual([recipient]);
      expect((await call("agentpay_get_stats")).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_check_payment", { destination_address: recipient, destination_chain_id: "stellar", amount: "0.01" })).result.structuredContent.success).toBe(true);
      expect((await call("agentpay_request_payment", purchase)).result.structuredContent.data).toMatchObject({ id: paymentId });
      expect((await call("agentpay_payment_status", { id: paymentId })).result.structuredContent.data).toMatchObject({ id: paymentId });
      expect((await call("agentpay_payment_history", { limit: 5 })).result.structuredContent.data).toMatchObject([{ id: paymentId }]);
      expect((await call("agentpay_recover_payment", { idempotencyKey: "surface-001" })).result.structuredContent.data).toMatchObject({ id: paymentId });
      expect((await call("agentpay_explorer_search", { limit: 10, query: "Verification" })).result.structuredContent.data).toMatchObject([{ id: paymentId }]);
      expect((await call("agentpay_explorer_request", { id: paymentId })).result.structuredContent.data).toMatchObject({ id: paymentId });
      expect((await call("agentpay_explain_error", { code: "RECIPIENT_TRUSTLINE_MISSING" })).result.structuredContent.data).toMatchObject({ code: "RECIPIENT_TRUSTLINE_MISSING", status: 409 });
      expect((await call("agentpay_explain_error", { code: "NOT_A_REAL_CODE" })).result.structuredContent.data).toMatchObject({ status: 500 });
      expect((await call("agentpay_get_error_catalog")).result.structuredContent.success).toBe(true);
      expect(fetcher).toHaveBeenCalledWith("https://stellar-policy-pay.vercel.app/api/explorer/requests?limit=10&q=Verification", expect.anything());

      const resources = await request("resources/list") as unknown as { result: { resources: Array<{ uri: string }> } };
      expect(resources.result.resources).toHaveLength(8);
      for (const uri of ["agentpay://config", "agentpay://vault/profile", "agentpay://vault/policy", "agentpay://vault/stats",
        "agentpay://vault/balance", "agentpay://chains", "agentpay://errors", "agentpay://schema"]) {
        const read = await request("resources/read", { uri }) as unknown as { result: { contents: unknown[] } };
        expect(read.result.contents).toHaveLength(1);
      }
      const readPayment = await request("resources/read", { uri: `agentpay://payments/${paymentId}` }) as unknown as { result: { contents: unknown[] } };
      expect(readPayment.result.contents).toHaveLength(1);
      const badPayment = await request("resources/read", { uri: "agentpay://payments/not-a-hash" }) as unknown as { error?: unknown };
      expect(badPayment.error).toBeDefined();

      const prompts = await request("prompts/list") as unknown as { result: { prompts: Array<{ name: string }> } };
      expect(prompts.result.prompts).toHaveLength(4);
      const promptNames = prompts.result.prompts.map(entry => entry.name);
      for (const name of promptNames) {
        const args = name === "pay_invoice"
          ? { recipient, destination_chain: "base-sepolia", amount: "1", service: "X", purpose: "Y", evidence: "invoice" }
          : name === "reconcile_payment" ? { payment_id: paymentId, idempotency_key: "surface-001" }
          : name === "explain_failure" ? { code: "RECIPIENT_TRUSTLINE_MISSING" } : {};
        const prompt = await request("prompts/get", { name, arguments: args }) as unknown as { result: { messages: unknown[] } };
        expect(prompt.result.messages.length).toBeGreaterThan(0);
      }
      const plainPrompt = await request("prompts/get", { name: "pay_invoice", arguments: { recipient, amount: "1", service: "X", purpose: "Y" } });
      expect(plainPrompt).toHaveProperty("result");
    });
  });

  it("turns unexpected tool failures into a structured TOOL_FAILED error", async () => {
    const failing = {
      config: () => { throw new Error("boom"); },
    } as unknown as AgentPayClient;
    const server = createAgentPayServer(failing);
    const [peer, endpoint] = InMemoryTransport.createLinkedPair();
    let sequence = 0;
    const request = (method: string, params?: Record<string, unknown>) => {
      const id = ++sequence;
      return new Promise<JSONRPCMessage>((resolve, reject) => {
        peer.onmessage = reply => { if ("id" in reply && reply.id === id) resolve(reply); };
        peer.send({ jsonrpc: "2.0", id, method, params }).catch(reject);
      });
    };
    await peer.start();
    await server.connect(endpoint);
    try {
      await request("initialize", { protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: "failure-test", version: "1" } });
      await peer.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      const response = await request("tools/call", { name: "agentpay_get_config", arguments: {} }) as unknown as
        { result: { isError: boolean; structuredContent: { success: boolean; error: { code: string } } } };
      expect(response.result).toMatchObject({ isError: true, structuredContent: { success: false, error: { code: "TOOL_FAILED" } } });
    } finally {
      await server.close();
      await peer.close();
    }
  });
});
