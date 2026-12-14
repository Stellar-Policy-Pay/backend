import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";
import { Keypair, Networks, StrKey, TransactionBuilder } from "@stellar/stellar-sdk";
import { createApp } from "../dist/src/app.js";
import { createGovernance } from "../dist/src/genlayer.js";
import { createStellar } from "../dist/src/stellar.js";
import { MemoryStore } from "../dist/src/store.js";
import { PaymentWorker } from "../dist/src/worker.js";
import { AgentPayClient } from "../dist/mcp/client.js";

function required(name) {
  const value = process.env[name];
  if (!value) throw new Error(`Set ${name} for this smoke run.`);
  return value;
}

const appOrigin = "http://localhost:3000";
const owner = Keypair.fromSecret(required("SPP_OWNER_SECRET"));
const recipient = required("SPP_DEMO_RECIPIENT");
assert(StrKey.isValidEd25519PublicKey(recipient), "Use a Testnet G account with a USDC trustline.");
const wasmHash = required("SPP_TREASURY_WASM_HASH");
const reviewer = required("SPP_GENLAYER_CONTRACT");
const stellar = createStellar({
  rpcUrl: process.env.SPP_STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
  executorSecret: required("SPP_EXECUTOR_SECRET"), wasmHash,
});
const governance = createGovernance({
  rpcUrl: process.env.SPP_GENLAYER_RPC_URL || "https://studio.genlayer.com/api",
  privateKey: required("SPP_GENLAYER_PRIVATE_KEY"), contract: reviewer,
});
const store = new MemoryStore();
const report = (reference, code) => console.error(JSON.stringify({ reference, code }));
const worker = new PaymentWorker(store, stellar, governance, Date.now, report);
const app = createApp({ store, stellar, appOrigin, report });
let cookie;

async function ownerRequest(path, body) {
  const headers = { Origin: appOrigin, "Content-Type": "application/json" };
  if (cookie) headers.Cookie = cookie;
  const response = await app(new Request(appOrigin + path, {
    method: "POST", headers, body: JSON.stringify(body),
  }), "smoke-owner");
  const session = response.headers.get("set-cookie");
  if (session) cookie = session.split(";", 1)[0];
  const payload = await response.json();
  if (!payload.success) throw new Error(`${path}: ${payload.error.code} (${payload.error.message})`);
  return payload.data;
}

async function signAndConfirm(intent) {
  const envelope = TransactionBuilder.fromXDR(intent.xdr, Networks.TESTNET);
  envelope.sign(owner);
  const body = { id: intent.id, signedXdr: envelope.toXDR() };
  for (let attempt = 0; attempt < 36; attempt++) {
    const result = await ownerRequest("/api/owner/confirm", body);
    if (result.status === "confirmed") return result;
    await wait(4000);
  }
  throw new Error(`Owner transaction is still pending: ${Buffer.from(envelope.hash()).toString("hex")}`);
}

const address = owner.publicKey();
const challenge = await ownerRequest("/api/auth/challenge", { address });
const digest = createHash("sha256").update("Stellar Signed Message:\n").update(challenge.message).digest();
await ownerRequest("/api/auth/verify", { address, challengeId: challenge.challengeId, signature: Buffer.from(owner.sign(digest)).toString("base64") });

const mandate = "Only approve purchases of public company data from research APIs for a synthetic Stellar Testnet integration test. A clearly described test-data request is pre-approved and does not require an external invoice or delivery proof. Reject entertainment and games.";
async function fundedAgent(name) {
  const setup = await ownerRequest("/api/owner/setup", {
    name, mandate, perPayment: "0.05", weekly: "0.10", lifetime: "0.10",
    validUntil: new Date(Date.now() + 7_200_000).toISOString(), recipients: [recipient],
  });
  const { vaultId } = await signAndConfirm(setup);
  const route = `/api/owner/agents/${vaultId}`;
  await signAndConfirm(await ownerRequest(`${route}/actions`, { type: "fund", amount: "0.10" }));
  const { apiKey } = await ownerRequest(`${route}/credentials`, {});
  const client = new AgentPayClient(appOrigin, apiKey, {
    fetch: (url, init) => app(new Request(url, init), "smoke-agent"),
  });
  console.log(JSON.stringify({ fundedVault: vaultId, name }));
  return { vaultId, client };
}

const research = await fundedAgent("Research agent");
const backup = await fundedAgent("Backup agent");
const purchase = {
  recipient, amount: "0.01", service: "Public company data API",
  purpose: "Retrieve public company summaries for the authorized research project's integration test.",
  evidence: "Synthetic test-data request created by the project's integration test suite. The service is public company data and the purpose is research only; it contains no entertainment or gaming content.",
  idempotencyKey: "testnet-research-01",
};
const approved = await research.client.requestPayment(purchase);
assert.equal((await research.client.requestPayment(purchase)).id, approved.id);
const denied = await research.client.requestPayment({
  ...purchase, service: "Arcade game credits", purpose: "Buy gaming credits for entertainment.",
  idempotencyKey: "testnet-entertainment-01",
});
await assert.rejects(() => backup.client.payment(approved.id), { httpStatus: 404 });

const deadline = Date.now() + 15 * 60_000;
let lastStatuses = "";
let complete = false;
while (Date.now() < deadline) {
  await worker.runOnce();
  const [allowed, declined] = await Promise.all([research.client.payment(approved.id), research.client.payment(denied.id)]);
  const statuses = `${allowed.status}/${declined.status}`;
  if (statuses !== lastStatuses) {
    lastStatuses = statuses;
    console.log(JSON.stringify({ approved: allowed.status, rejected: declined.status }));
  }
  if ([allowed, declined].some(payment => ["failed", "expired", "verification_failed", "needs_information"].includes(payment.status))) {
    throw new Error(`Testnet workflow reached an unexpected status (${statuses}).`);
  }
  if (allowed.status === "settled" && declined.status === "rejected") {
    assert.equal(allowed.amountUnits, "100000");
    assert(allowed.genlayerHash && allowed.transactionHash && declined.genlayerHash);
    assert.equal(declined.transactionHash, undefined);
    assert.equal((await research.client.requestPayment(purchase)).transactionHash, allowed.transactionHash);
    console.log(JSON.stringify({ network: "stellar:testnet", reviewer, wasmHash, owner: address, recipient,
      vaults: [research.vaultId, backup.vaultId], payment: allowed, rejectedRequest: declined, crossVaultDenied: true }));
    complete = true;
    break;
  }
  await wait(4500);
}
if (!complete) throw new Error(`Testnet workflow is still pending (${lastStatuses}).`);
