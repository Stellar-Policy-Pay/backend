import { DEFAULT_NEGOTIATED_PROTOCOL_VERSION, InMemoryTransport, type JSONRPCMessage } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { AgentPayClient } from "../mcp/client.js";
import { createAgentPayServer } from "../mcp/tools.js";
import { createApp } from "../src/app.js";
import { hashText, parsePolicy } from "../src/domain.js";
import type { OwnerChain, Settlement } from "../src/stellar-port.js";
import { MemoryStore } from "../src/store.js";

const recipient = "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5";
const treasuryId = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const id = `0x${"1".repeat(64)}`;
const apiKey = `spp_${"a".repeat(43)}`;
const purchase = { recipient, amount: "0.0000001", service: "Data API", purpose: "Research sample", idempotencyKey: "research-001" };
const record = {
  ...purchase, id, treasuryId, agentId: treasuryId, amountUnits: "1", policyVersion: 1,
  status: "queued", createdAt: "2026-11-28T10:00:00.000Z", expiresAt: "2026-11-28T11:00:00.000Z",
};

describe("the MCP payment client", () => {
  it("submits the same scoped credential, decimal string and retry key", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ success: true, data: record })));
    const client = new AgentPayClient("http://127.0.0.1:3001", apiKey, { fetch: fetcher });
    expect(await client.requestPayment(purchase)).toMatchObject({ id, status: "queued", amountUnits: "1" });
    const [url, options] = fetcher.mock.calls[0]!;
    expect(url).toBe("http://127.0.0.1:3001/api/v1/payments");
    expect(options).toMatchObject({ method: "POST", redirect: "error", headers: { Authorization: `Bearer ${apiKey}` } });
    expect(JSON.parse(String(options?.body))).toMatchObject(purchase);
  });

  it("rejects invalid addresses and a settlement response without proof", async () => {
    const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(JSON.stringify({ success: true, data: { ...record, status: "settled" } })));
    const client = new AgentPayClient("https://stellar-policy-pay.example", apiKey, { fetch: fetcher });
    await expect(client.requestPayment({ ...purchase, recipient: "0x1234" })).rejects.toMatchObject({ code: "INVALID_REQUEST" });
    expect(fetcher).not.toHaveBeenCalled();
    await expect(client.payment(id)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
  });

  it("treats a timed-out request as unresolved and preserves its retry identity", async () => {
    const fetcher = vi.fn<typeof fetch>()
      .mockRejectedValueOnce(new DOMException("Request expired", "TimeoutError"))
      .mockResolvedValueOnce(Response.json({ success: true, data: record }));
    const client = new AgentPayClient("http://127.0.0.1:3001", apiKey, { fetch: fetcher });
    await expect(client.requestPayment(purchase)).rejects.toMatchObject({ code: "REQUEST_TIMEOUT" });
    await expect(client.requestPayment(purchase)).resolves.toMatchObject({ id });
    expect(fetcher.mock.calls[1]?.[1]?.body).toBe(fetcher.mock.calls[0]?.[1]?.body);
  });

  it("fetches bounded history even when the full REST history exceeds the MCP response cap", async () => {
    const origin = "http://127.0.0.1:3001";
    const now = Date.parse("2026-11-28T10:00:00.000Z");
    const policy = parsePolicy({ mandate: "Approved data purchases.", recipients: [recipient], perPayment: "1",
      weekly: "2", lifetime: "3", validUntil: "2026-12-30T00:00:00Z" }, now);
    const store = new MemoryStore({
      vaults: [{ id: treasuryId, owner: recipient, name: "Data vault", policy, policyVersion: 1, keyDigest: hashText(apiKey) }],
      payments: Array.from({ length: 400 }, (_, index) => ({
        id: hashText(String(index)), vaultId: treasuryId, recipient, amountUnits: "1", service: "s".repeat(2000),
        purpose: "p".repeat(2000), policyVersion: 1, mandateHash: policy.mandateHash, requestHash: id,
        idempotencyKey: String(index), inputHash: id, createdAt: now + index, expiresAt: now + 3_600_000, status: "failed",
      })),
    });
    const app = createApp({ store, stellar: {} as OwnerChain & Settlement, appOrigin: origin, now: () => now });
    const client = new AgentPayClient(origin, apiKey, { fetch: (input, init) => app(new Request(input, init)) });
    await expect(client.history(2)).resolves.toMatchObject([{ id: hashText("399") }, { id: hashText("398") }]);
    const unbounded = await app(new Request(origin + "/api/v1/payments", { headers: { authorization: "Bearer " + apiKey } }));
    expect((await unbounded.json()).data).toHaveLength(25);
    const capped = await app(new Request(origin + "/api/v1/payments?limit=100", { headers: { authorization: "Bearer " + apiKey } }));
    expect((await capped.json()).data).toHaveLength(100);
    const invalid = await app(new Request(origin + "/api/v1/payments?limit=-1", { headers: { authorization: "Bearer " + apiKey } }));
    expect(invalid.status).toBe(400);
  });

  it("exercises payment submission, status, and history through the MCP protocol", async () => {
    const fetcher = vi.fn<typeof fetch>().mockImplementation(async (_url, options) =>
      Response.json({ success: true, data: options?.method === "GET" && new URL(String(_url)).pathname.endsWith("/payments") ? [record] : record }));
    const server = createAgentPayServer(new AgentPayClient("http://127.0.0.1:3001", apiKey, { fetch: fetcher }));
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
      expect(await request("initialize", { protocolVersion: DEFAULT_NEGOTIATED_PROTOCOL_VERSION, capabilities: {},
        clientInfo: { name: "test-client", version: "1" } })).toHaveProperty("result");
      await peer.send({ jsonrpc: "2.0", method: "notifications/initialized" });
      expect(await request("tools/list")).toMatchObject({ result: { tools: expect.arrayContaining([
        expect.objectContaining({ name: "agentpay_request_payment" }), expect.objectContaining({ name: "agentpay_payment_status" }),
        expect.objectContaining({ name: "agentpay_payment_history" }),
      ]) } });
      const output = (data: unknown) => ({ result: { structuredContent: { success: true, data } } });
      expect(await request("tools/call", { name: "agentpay_request_payment", arguments: purchase })).toMatchObject(output({ id }));
      expect(await request("tools/call", { name: "agentpay_payment_status", arguments: { id } })).toMatchObject(output({ id }));
      expect(await request("tools/call", { name: "agentpay_payment_history", arguments: { limit: 1 } })).toMatchObject(output([{ id }]));
      fetcher.mockResolvedValueOnce(Response.json({ success: false, error: { code: "NOT_FOUND", message: "No payment" } }, { status: 404 }));
      expect(await request("tools/call", { name: "agentpay_payment_status", arguments: { id } })).toMatchObject({ result: { isError: true } });
    } finally {
      await server.close();
      await peer.close();
    }
  });
});
