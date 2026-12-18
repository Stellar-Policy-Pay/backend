import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Hex } from "viem";
import type { CctpMintHandler } from "../src/bridge/mint.js";
import type { CctpMintSubmission, CctpPreparedMint, EvmCctpRoute } from "../src/bridge/types.js";
import { createOneShotEvmRelay, ONESHOT_DEFAULT_URL, supportsOneShot } from "../src/bridge/oneshot.js";

const mocks = vi.hoisted(() => ({
  call: vi.fn(),
  getChainId: vi.fn(),
  getBlockNumber: vi.fn(),
  getCode: vi.fn(),
  getTransactionCount: vi.fn(),
  getTransactionReceipt: vi.fn(),
  verifies: vi.fn(() => true),
}));

vi.mock("viem", async importOriginal => {
  const actual = await importOriginal<typeof import("viem")>();
  return {
    ...actual,
    createPublicClient: vi.fn(() => ({
      call: mocks.call, getChainId: mocks.getChainId, getBlockNumber: mocks.getBlockNumber,
      getCode: mocks.getCode, getTransactionCount: mocks.getTransactionCount,
      getTransactionReceipt: mocks.getTransactionReceipt,
    })),
  };
});
vi.mock("../src/bridge/calls.js", () => ({
  evmMint: vi.fn(() => ({ to: "0x0000000000000000000000000000000000000001", data: "0xdeadbeef", value: "0x0" })),
}));
vi.mock("../src/bridge/receipts.js", () => ({ verifiesEvmMint: mocks.verifies }));
vi.mock("@metamask/smart-accounts-kit", () => ({
  Implementation: { Stateless7702: "Stateless7702" },
  ScopeType: { FunctionCall: 0 },
  createDelegation: vi.fn((input: unknown) => ({ ...(input as object), signature: "0x" })),
  getSmartAccountsEnvironment: vi.fn(() => ({ implementations: { EIP7702StatelessDeleGatorImpl: "0x0000000000000000000000000000000000000002" } })),
  toMetaMaskSmartAccount: vi.fn(async () => ({
    address: "0x3610a353F24A5f6c48Ba8e2B86b594711f77726b", environment: {},
    signDelegation: vi.fn(async () => "0xsig"),
  })),
}));

const ROUTE: EvmCctpRoute = {
  family: "evm", domain: 6, slug: "base-sepolia", label: "Base Sepolia", network: "testnet",
  explorer: "https://base-sepolia.blockscout.com", transactionExplorer: "https://base-sepolia.blockscout.com/tx/{hash}",
  chainId: 84532, usdc: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
  tokenMessenger: "0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA",
  messageTransmitter: "0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275",
  availability: "configured", sourceSponsorship: "smart_account_or_signed_authorization",
};
const KEY = ("0x" + "11".repeat(32)) as Hex;
const PREPARED = {
  family: "evm" as const, chainId: 84532, domain: 6,
  mint: { to: ROUTE.messageTransmitter, data: "0xdeadbeef" as const, value: "0x0" as const },
  message: ("0x" + "ab".repeat(200)) as `0x${string}`,
  attestation: ("0x" + "cd".repeat(32)) as `0x${string}`,
  nonce: ("0x" + "11".repeat(32)) as `0x${string}`,
  sourceDomain: 27, expectedSender: ("0x" + "22".repeat(32)) as `0x${string}`, expectedAmountUnits: "1000",
  expectedRecipient: "0x" + "33".repeat(20), expectedRecipientBytes32: ("0x" + "33".repeat(32)) as `0x${string}`,
  tokenMessenger: ROUTE.tokenMessenger, messageTransmitter: ROUTE.messageTransmitter, token: ROUTE.usdc,
};
const CAPABILITIES = {
  feeCollector: "0xE52FdaDb83C03Ab67D2d91f331bAb6251347e34a",
  targetAddress: "0xf1ef956eff4181Ce913b664713515996858B9Ca9",
  tokens: [{ address: ROUTE.usdc, symbol: "USDC", decimals: 6 }],
};
const RECEIPT_TX = "0xa1" + "11".repeat(31);
let rpcMethod: (method: string) => unknown;
let fetchMock: ReturnType<typeof vi.fn>;

async function prepare(relay: CctpMintHandler, prepared: CctpPreparedMint): Promise<CctpMintSubmission> {
  if (!relay.prepareMint) throw new Error("prepareMint is unavailable");
  const submission = await relay.prepareMint(prepared);
  if (!submission) throw new Error("prepareMint returned no submission");
  return submission;
}

async function broadcast(relay: CctpMintHandler, prepared: CctpPreparedMint, submission: CctpMintSubmission) {
  if (!relay.broadcastMint) throw new Error("broadcastMint is unavailable");
  return relay.broadcastMint(prepared, submission);
}

function defaultRpc(method: string): unknown {
  if (method === "relayer_getCapabilities") return { "84532": CAPABILITIES };
  if (method === "relayer_estimate7710Transaction") return { success: true, requiredPaymentAmount: "100000", context: "ctx" };
  if (method === "relayer_send7710Transaction") return "0xaccepted";
  if (method === "relayer_getStatus") return { status: 200, receipt: { transactionHash: RECEIPT_TX } };
  throw new Error(`unexpected method ${method}`);
}

beforeEach(() => {
  mocks.call.mockReset().mockResolvedValue({ data: "0x" + "0".repeat(63) + "1" });
  mocks.getChainId.mockReset().mockResolvedValue(84532);
  mocks.getBlockNumber.mockReset().mockResolvedValue(123n);
  mocks.getCode.mockReset().mockResolvedValue("0x");
  mocks.getTransactionCount.mockReset().mockResolvedValue(7);
  mocks.getTransactionReceipt.mockReset().mockResolvedValue({ status: "success", blockNumber: 124n, logs: [] });
  mocks.verifies.mockReset().mockReturnValue(true);
  rpcMethod = defaultRpc;
  fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as { id: number; method: string; params: unknown };
    const result = rpcMethod(body.method);
    if (result && typeof result === "object" && "rpcError" in result)
      return Response.json({ jsonrpc: "2.0", id: body.id, error: (result as { rpcError: unknown }).rpcError });
    return Response.json({ jsonrpc: "2.0", id: body.id, result });
  });
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("the 1Shot gasless CCTP mint relayer", () => {
  it("only enables testnet chains the relayer supports", () => {
    expect(supportsOneShot({ ...ROUTE, chainId: 84532 })).toBe(true);
    expect(supportsOneShot({ ...ROUTE, chainId: 11155111 })).toBe(true);
    expect(supportsOneShot({ ...ROUTE, chainId: 5042002 })).toBe(true);
    expect(supportsOneShot({ ...ROUTE, chainId: 43113 })).toBe(false);
    expect(supportsOneShot({ ...ROUTE, chainId: 421614 })).toBe(false);
  });

  it("rejects an insecure endpoint before any network call", () => {
    expect(() => createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: "http://relayer.example/relayers" }))
      .toThrow(expect.objectContaining({ code: "CCTP_1SHOT_CONFIG", status: 503 }));
  });

  it("validates the network and simulation before preparing a mint", async () => {
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    await expect(prepare(relay, { ...PREPARED, domain: 0 })).rejects.toMatchObject({ code: "CCTP_WRONG_NETWORK" });
    mocks.call.mockResolvedValueOnce({ data: "0x0" });
    await expect(prepare(relay, PREPARED)).rejects.toMatchObject({ code: "CCTP_MINT_REJECTED", status: 409 });
    const submission = await prepare(relay, PREPARED);
    expect(submission).toMatchObject({ signedTransaction: "1shot", preparedLedger: 123 });
    expect(submission.relayTaskId).toBe(submission.transactionHash);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("builds, estimates, and broadcasts an EIP-7702 1Shot bundle", async () => {
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL, delegationSecret: "a-delegation-secret" });
    const submission = await relay.submitMint(PREPARED);
    expect(submission).toMatchObject({ signedTransaction: "1shot", broadcastStatus: "submitted" });
    const methods = fetchMock.mock.calls.map(call => JSON.parse(String((call[1] as RequestInit).body)).method);
    expect(methods).toEqual(["relayer_getCapabilities", "relayer_estimate7710Transaction", "relayer_send7710Transaction"]);
    const send = JSON.parse(String((fetchMock.mock.calls[2]![1] as RequestInit).body));
    expect(send.params).toMatchObject({ chainId: "84532", taskId: submission.relayTaskId, context: "ctx", delegationSecret: "a-delegation-secret" });
    expect(send.params.transactions[0].executions).toHaveLength(2);
    expect(send.params.transactions[0].permissionContext).toHaveLength(1);
  });

  it("re-estimates when the relayer requires a different fee and tolerates duplicate tasks", async () => {
    let estimates = 0;
    rpcMethod = method => {
      if (method === "relayer_estimate7710Transaction") {
        estimates++;
        return { success: true, requiredPaymentAmount: estimates === 1 ? "500000" : "500000", context: "ctx" };
      }
      if (method === "relayer_send7710Transaction") return { rpcError: { code: 4214, message: "already submitted" } };
      return defaultRpc(method);
    };
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    const submission = await relay.submitMint(PREPARED);
    expect(submission.broadcastStatus).toBe("submitted");
    expect(estimates).toBe(2);
  });

  it("rejects a mismatched journal, failed estimate, incompatible account code, and missing token support", async () => {
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    const submission = await prepare(relay, PREPARED);
    await expect(broadcast(relay, PREPARED, { ...submission, signedTransaction: "raw" })).rejects.toMatchObject({ code: "CCTP_JOURNAL_MISMATCH" });
    await expect(broadcast(relay, PREPARED, { ...submission, transactionHash: "0x" + "01".repeat(32) })).rejects.toMatchObject({ code: "CCTP_JOURNAL_MISMATCH" });

    rpcMethod = method => method === "relayer_estimate7710Transaction" ? { success: false, error: "quote failed" } : defaultRpc(method);
    await expect(broadcast(relay, PREPARED, submission)).rejects.toMatchObject({ code: "CCTP_1SHOT_ESTIMATE_FAILED" });

    mocks.getCode.mockResolvedValue("0x1234");
    rpcMethod = defaultRpc;
    await expect(broadcast(relay, PREPARED, submission)).rejects.toMatchObject({ code: "CCTP_1SHOT_UPGRADE_REQUIRED" });

    mocks.getCode.mockResolvedValue("0x" + "0000000000000000000000000000000000000002" + "00".repeat(20));
    rpcMethod = method => method === "relayer_getCapabilities"
      ? { "84532": { ...CAPABILITIES, tokens: [{ address: "0x0000000000000000000000000000000000000099", symbol: "DAI", decimals: 18 }] } }
      : defaultRpc(method);
    const fresh = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    await expect(broadcast(fresh, PREPARED, submission)).rejects.toMatchObject({ code: "CCTP_1SHOT_TOKEN" });

    rpcMethod = method => method === "relayer_getCapabilities" ? {} : defaultRpc(method);
    const unsupported = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    await expect(broadcast(unsupported, PREPARED, submission)).rejects.toMatchObject({ code: "CCTP_1SHOT_UNSUPPORTED" });
  });

  it("reconciles pending, failed, confirmed, and verification-failed 1Shot tasks", async () => {
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    const submission = await prepare(relay, PREPARED);
    const hash = submission.relayTaskId!;

    await expect(relay.reconcileMint(PREPARED, hash, { ...submission, broadcastStatus: "unknown" }))
      .resolves.toMatchObject({ status: "pending" });
    const submitted = { ...submission, broadcastStatus: "submitted" as const };

    rpcMethod = () => ({ status: 400 });
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "failed" });

    rpcMethod = () => ({ status: 200 });
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "pending" });

    rpcMethod = defaultRpc;
    mocks.getTransactionReceipt.mockRejectedValueOnce(new Error("not indexed"));
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "pending" });

    mocks.getTransactionReceipt.mockResolvedValueOnce({ status: "reverted", blockNumber: 125n, logs: [] });
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "failed", ledger: 125 });

    mocks.getTransactionReceipt.mockResolvedValueOnce({ status: "success", blockNumber: 126n, logs: [] });
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "confirmed", transactionHash: RECEIPT_TX, ledger: 126 });

    mocks.verifies.mockReturnValueOnce(false);
    mocks.getTransactionReceipt.mockResolvedValueOnce({ status: "success", blockNumber: 127n, logs: [] });
    await expect(relay.reconcileMint(PREPARED, hash, submitted)).resolves.toMatchObject({ status: "verification_failed", ledger: 127 });

    rpcMethod = () => ({ rpcError: { code: 4208, message: "unknown task" } });
    await expect(relay.reconcileMint(PREPARED, hash)).resolves.toMatchObject({ status: "pending" });
  });

  it("maps 1Shot RPC errors to actionable CCTP errors", async () => {
    const relay = createOneShotEvmRelay(ROUTE, "https://sepolia.base.org", KEY, { url: ONESHOT_DEFAULT_URL });
    const cases: Array<[number, string, number]> = [
      [4203, "CCTP_1SHOT_RATE_LIMITED", 429],
      [4200, "CCTP_1SHOT_INSUFFICIENT_FEE", 503],
      [4205, "CCTP_1SHOT_INSUFFICIENT_FEE", 503],
      [4204, "CCTP_1SHOT_QUOTE_EXPIRED", 409],
      [4214, "CCTP_1SHOT_DUPLICATE_TASK", 409],
      [5000, "CCTP_1SHOT_RPC", 503],
    ];
    for (const [code, expected, status] of cases) {
      rpcMethod = () => ({ rpcError: { code, message: "relayer failure" } });
      await expect(relay.reconcileMint(PREPARED, "0x" + "01".repeat(32))).rejects.toMatchObject({ code: expected, status });
    }
    fetchMock.mockRejectedValueOnce(new DOMException("timed out", "TimeoutError"));
    await expect(relay.reconcileMint(PREPARED, "0x" + "01".repeat(32))).rejects.toMatchObject({ code: "CCTP_1SHOT_UNAVAILABLE", status: 503 });
    fetchMock.mockResolvedValueOnce(new Response("gateway error", { status: 502 }));
    await expect(relay.reconcileMint(PREPARED, "0x" + "01".repeat(32))).rejects.toMatchObject({ code: "CCTP_1SHOT_RPC", status: 503 });
  });
});
