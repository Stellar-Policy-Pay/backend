import { readFile } from "node:fs/promises";
import { createAccount, createClient, isSuccessful } from "genlayer-js";
import { studionet } from "genlayer-js/chains";
import { TransactionStatus } from "genlayer-js/types";
import { isAddress } from "viem";

const endpoint = process.env.SPP_GENLAYER_RPC_URL || "https://studio.genlayer.com/api";
const key = process.env.SPP_GENLAYER_PRIVATE_KEY || "";
if (!/^0x[0-9a-f]{64}$/.test(key)) throw new Error("Set SPP_GENLAYER_PRIVATE_KEY to a dedicated StudioNet key.");
const account = createAccount(key);
const client = createClient({ chain: studionet, endpoint, account });
if (await client.getChainId() !== 61999) throw new Error("This deployer requires StudioNet (61999).");

const args = process.argv.slice(2);
let hash;
if (args[0] === "--resume") {
  if (!/^0x[0-9a-f]{64}$/.test(args[1] || "")) throw new Error("Supply the original deployment hash after --resume.");
  hash = args[1];
} else {
  const source = args[0] || "../contracts/genlayer/AgentMandate.py";
  const code = await readFile(source, "utf8");
  const { distribution, feeValue } = await client.estimateTransactionFees();
  hash = await client.deployContract({ code, args: [], leaderOnly: false, fees: { distribution, feeValue } });
}
console.error(`StudioNet deployment ${hash}`);
const receipt = await client.waitForTransactionReceipt({ hash, waitUntil: "finalized", interval: 5000, retries: 60 });
const lifecycleState = String(receipt.lifecycle?.state ?? "").toUpperCase();
const receiptStatus = String(receipt.statusName ?? receipt.status_name ?? receipt.status ?? "").toUpperCase();
if (lifecycleState !== TransactionStatus.FINALIZED && receiptStatus !== TransactionStatus.FINALIZED) {
  throw new Error(`StudioNet deployment ${hash} did not finalize successfully.`);
}
if (!isSuccessful(receipt)) throw new Error(`StudioNet deployment ${hash} failed execution.`);
const contract =
  receipt.data?.contract_address ??
  receipt.txDataDecoded?.contractAddress ??
  receipt.to_address;
if (typeof contract !== "string" || !isAddress(contract)) {
  throw new Error(`Look up the deployed contract in the finalized StudioNet receipt ${hash}.`);
}
let schema;
try {
  schema = await client.getContractSchema(contract);
} catch (error) {
  throw new Error(`Finalized transaction ${hash} did not expose a readable contract at ${contract}: ${error.message}`);
}
const methods = schema?.methods ?? {};
for (const method of ["register_policy", "evaluate", "get_policy", "get_decision"]) {
  if (!(method in methods)) throw new Error(`Contract ${contract} is missing expected method ${method}.`);
}
console.log(JSON.stringify({ chainId: 61999, contract, transactionHash: hash, operator: account.address }, null, 2));
