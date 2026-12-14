import { beforeEach, describe, expect, it, vi } from "vitest";
import { createGovernance } from "../src/genlayer.js";

const sdk = vi.hoisted(() => ({
  getChainId: vi.fn(), getTransaction: vi.fn(), readContract: vi.fn(),
  sendRawTransaction: vi.fn(), estimateTransactionFees: vi.fn(),
  writeContract: vi.fn(), signTransaction: vi.fn(),
}));
vi.mock("genlayer-js", () => ({
  createAccount: () => ({ signTransaction: sdk.signTransaction }),
  createClient: ({ account }: { account?: unknown }) => ({
    ...sdk,
    writeContract: (input: unknown) => sdk.writeContract(input, account),
  }),
  isSuccessful: (receipt: { ok: boolean }) => receipt.ok,
}));

const config = {
  rpcUrl: "https://studio.genlayer.com/api",
  privateKey: `0x${"2".repeat(64)}`,
  contract: `0x${"1".repeat(40)}`,
};
const signedBytes = "0xabcdef";
const reference = "0x800d501693feda2226878e1ec7869eef8919dbc5bd10c2bcd031b94d73492860";

describe("GenLayer StudioNet adapter", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    sdk.getChainId.mockResolvedValue(61999);
  });

  it("requires the finalized status even when an accepted execution succeeded", async () => {
    const governance = createGovernance(config);
    sdk.getTransaction.mockResolvedValueOnce({ statusName: "ACCEPTED", ok: true })
      .mockResolvedValueOnce({ statusName: "FINALIZED", ok: true })
      .mockResolvedValueOnce({ statusName: "FINALIZED", ok: false });
    expect(await governance.inspect(reference)).toBe("pending");
    expect(await governance.inspect(reference)).toBe("succeeded");
    expect(await governance.inspect(reference)).toBe("failed");
  });

  it("recognizes the string status returned directly by StudioNet", async () => {
    const governance = createGovernance(config);
    sdk.getTransaction.mockResolvedValueOnce({ status: "ACCEPTED", ok: true })
      .mockResolvedValueOnce({ status: "FINALIZED", ok: true });
    expect(await governance.inspect(reference)).toBe("pending");
    expect(await governance.inspect(reference)).toBe("succeeded");
  });

  it("recognizes numeric status with snake_case named status from StudioNet", async () => {
    const governance = createGovernance(config);
    sdk.getTransaction.mockResolvedValueOnce({ status: 7, status_name: "Finalized", ok: true });
    expect(await governance.inspect(reference)).toBe("succeeded");
    sdk.getTransaction.mockResolvedValueOnce({ status: 8, status_name: "Canceled", ok: false });
    expect(await governance.inspect(reference)).toBe("failed");
  });

  it("inspects missing writes without sending them", async () => {
    sdk.getTransaction.mockRejectedValue(Object.assign(new Error(), { name: "TransactionNotFoundError" }));
    expect(await createGovernance(config).inspect(reference)).toBe("missing");
    expect(sdk.sendRawTransaction).not.toHaveBeenCalled();
  });

  it("persists the signed envelope before a caller can broadcast it", async () => {
    const persist = vi.fn().mockResolvedValue(undefined);
    sdk.signTransaction.mockResolvedValue(signedBytes);
    sdk.estimateTransactionFees.mockResolvedValue({ distribution: undefined, feeValue: 0n });
    sdk.writeContract.mockImplementation(async (_input, account) => {
      const signed = await account.signTransaction({});
      expect(persist).toHaveBeenCalledWith({ reference, rawTransaction: signed });
      return reference;
    });
    await createGovernance(config).submit("evaluate", ["request", "policy", "digest", "{}"], persist);
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("rejects an inconsistent journal and reads only finalized state", async () => {
    const governance = createGovernance(config);
    await expect(governance.rebroadcast({ reference, rawTransaction: "0x01" })).rejects.toThrow(/journal/i);
    sdk.sendRawTransaction.mockResolvedValue(reference);
    await governance.rebroadcast({ reference, rawTransaction: signedBytes });
    expect(sdk.sendRawTransaction).toHaveBeenCalledWith({ serializedTransaction: signedBytes });
    sdk.readContract.mockResolvedValue("{}");
    expect(await governance.read("get_decision", "request")).toBe("{}");
    expect(sdk.readContract).toHaveBeenCalledWith(expect.objectContaining({ functionName: "get_decision", transactionHashVariant: "latest-final" }));
  });

  it("refuses reads on a different chain", async () => {
    sdk.getChainId.mockResolvedValue(61997);
    await expect(createGovernance(config).read("get_policy", "policy")).rejects.toThrow(/61999/);
    expect(sdk.readContract).not.toHaveBeenCalled();
  });
});
