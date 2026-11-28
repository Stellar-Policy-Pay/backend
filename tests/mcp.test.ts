import { describe, expect, it, vi } from "vitest";
import { AgentPayClient } from "../mcp/client.js";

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
});
