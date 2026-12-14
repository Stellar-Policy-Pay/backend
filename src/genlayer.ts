import { createAccount, createClient, isSuccessful } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { TransactionHashVariant, TransactionStatus } from "genlayer-js/types";
import { isAddress, keccak256, type Hex } from "viem";

export interface GovernanceJournal {
  reference: string;
  rawTransaction: string;
}

export interface Governance {
  submit(
    method: "register_policy" | "evaluate",
    args: (string | bigint | number)[],
    persist: (journal: GovernanceJournal) => Promise<void>,
  ): Promise<void>;
  inspect(reference: string): Promise<"missing" | "pending" | "succeeded" | "failed">;
  rebroadcast(journal: GovernanceJournal): Promise<void>;
  read(method: "get_policy" | "get_decision", key: string): Promise<string>;
}

const hasDigest = (value: string): value is Hex => /^0x[0-9a-f]{64}$/.test(value);

function receiptStatus(receipt: unknown): string {
  const value = receipt as { statusName?: unknown; status_name?: unknown; status?: unknown; lifecycle?: { state?: unknown } };
  const status = value.statusName ?? value.status_name ?? value.status ?? value.lifecycle?.state ?? "";
  return String(status).toUpperCase();
}

function missingTransaction(error: unknown): boolean {
  let cursor = error;
  for (let depth = 0; depth < 6; depth++) {
    if (!cursor || typeof cursor !== "object") return false;
    const { name, cause } = cursor as { name?: unknown; cause?: unknown };
    if (name === "TransactionNotFoundError" || name === "ResourceNotFoundRpcError") return true;
    cursor = cause;
  }
  return false;
}

export function createGovernance(options: { rpcUrl: string; privateKey: string; contract: string }): Governance {
  const { rpcUrl, privateKey, contract } = options;
  if (!isAddress(contract)) throw new Error("Set a valid StudioNet governance contract address.");
  if (!hasDigest(privateKey)) throw new Error("Set a valid StudioNet operator key.");
  const clientOptions = { chain: studionet, endpoint: rpcUrl };
  const account = createAccount(privateKey);
  const client = createClient({ ...clientOptions, account });
  let networkCheck: Promise<void> | undefined;

  function checkNetwork(): Promise<void> {
    networkCheck ??= client.getChainId().then((chainId) => {
      if (chainId !== 61999) throw new Error("The GenLayer RPC must be StudioNet (61999).");
    }).catch((error: unknown) => {
      networkCheck = undefined;
      throw error;
    });
    return networkCheck;
  }

  return {
    async submit(method, args, persist) {
      await checkNetwork();
      let reference: Hex | undefined;
      const originalSign = account.signTransaction;
      const signTransaction = async (...parameters: Parameters<typeof originalSign>) => {
        if (reference) throw new Error("A GenLayer transaction is already saved for this submission.");
        const rawTransaction = await originalSign(...parameters);
        const signedReference = keccak256(rawTransaction);
        await persist({ reference: signedReference, rawTransaction });
        reference = signedReference;
        return rawTransaction;
      };
      const signer = createClient({
        ...clientOptions,
        account: { ...account, signTransaction: signTransaction as typeof originalSign },
      });
      const { distribution, feeValue } = await signer.estimateTransactionFees();
      const submitted = await signer.writeContract({
        address: contract, functionName: method, args,
        fees: { distribution, feeValue },
      });
      if (!reference || submitted !== reference) {
        throw new Error("GenLayer returned a different reference from the saved transaction.");
      }
    },
    async inspect(reference) {
      if (!hasDigest(reference)) throw new Error("Invalid GenLayer transaction reference.");
      await checkNetwork();
      try {
        const receipt = await client.getTransaction({
          hash: reference as Parameters<typeof client.getTransaction>[0]["hash"],
        });
        if (!receipt) return "missing";
        const status = receiptStatus(receipt);
        if (status === TransactionStatus.CANCELED) return "failed";
        if (status !== TransactionStatus.FINALIZED) return "pending";
        return isSuccessful(receipt) ? "succeeded" : "failed";
      } catch (error) {
        if (missingTransaction(error)) return "missing";
        throw error;
      }
    },
    async rebroadcast({ reference, rawTransaction }) {
      if (!hasDigest(reference) || rawTransaction.length > 2_000_002 || rawTransaction.length % 2 !== 0 ||
          !/^0x[0-9a-f]+$/.test(rawTransaction) ||
          keccak256(rawTransaction as Hex) !== reference) {
        throw new Error("The saved GenLayer journal does not match its reference.");
      }
      await checkNetwork();
      const submitted = await client.sendRawTransaction({ serializedTransaction: rawTransaction as Hex });
      if (submitted !== reference) throw new Error("GenLayer returned a different reference from the saved transaction.");
    },
    async read(method, key) {
      await checkNetwork();
      const result = await client.readContract({
        address: contract, functionName: method, args: [key],
        transactionHashVariant: TransactionHashVariant.LATEST_FINAL, jsonSafeReturn: true,
      });
      if (typeof result !== "string") throw new Error("GenLayer returned malformed contract state.");
      return result;
    },
  };
}
