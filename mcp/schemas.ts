import { z } from "zod";
import { amountSchema, hash32, recipientAddress, vaultAddress } from "../src/domain.js";

export const paymentOutput = z.object({
  id: hash32,
  vaultId: vaultAddress.optional(),
  treasuryId: vaultAddress,
  agentId: vaultAddress,
  recipient: z.string(),
  amount: amountSchema,
  amountUnits: z.string().regex(/^[1-9]\d*$/),
  service: z.string(),
  purpose: z.string(),
  policyVersion: z.number().int().positive(),
  status: z.enum([
    "queued", "evaluating", "awaiting_finality", "approved", "executing", "bridging", "awaiting_settlement", "settled",
    "rejected", "needs_information", "expired", "failed", "verification_failed",
  ]),
  decision: z.enum(["approved", "rejected", "needs_information"]).optional(),
  genlayerHash: hash32.optional(),
  transactionHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  reason: z.string().optional(),
  paid: z.boolean().optional(),
  denialCode: z.string().optional(),
  destinationDomain: z.number().int().nonnegative().optional(),
  destinationChain: z.string().optional(),
  destinationLabel: z.string().optional(),
  destinationFamily: z.string().optional(),
  destinationAddress: z.string().optional(),
  mintRecipient: z.string().optional(),
  route: z.object({ sourceDomain: z.number().int(), sourceChain: z.string(),
    destinationDomain: z.number().int(), destinationChain: z.string(), destinationLabel: z.string(),
    destinationFamily: z.string() }).optional(),
  bridge: z.object({ status: z.string(), transferId: z.string(),
    sourceTransactionHash: z.string().optional(), destinationTransactionHash: z.string().optional(),
    sourceExplorerUrl: z.string().optional(), destinationExplorerUrl: z.string().optional(),
    amountUnits: z.string(), maxFeeUnits: z.string(), netAmountUnits: z.string().optional(), error: z.string().optional() }).optional(),
  sourceExplorerUrl: z.string().optional(),
  destinationExplorerUrl: z.string().optional(),
  explorerUrl: z.string().optional(),
  pollUrl: z.string().optional(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
}).passthrough();

export const policyOutput = z.object({
  version: z.number().int().positive(),
  mandate: z.string(),
  mandateHash: hash32,
  perPayment: amountSchema,
  daily: amountSchema.optional(),
  weekly: amountSchema,
  lifetime: amountSchema,
  validUntil: z.iso.datetime(),
  recipients: z.array(recipientAddress),
  destinations: z.array(z.object({ domain: z.number().int(), chain: z.string(), label: z.string(),
    family: z.string(), address: z.string() })).optional(),
});

export const profileOutput = z.object({
  vaultId: vaultAddress,
  treasuryId: vaultAddress,
  agentId: vaultAddress,
  name: z.string(),
  status: z.enum(["active", "paused", "revoked"]),
  executor: z.string(),
  token: z.string(),
  balance: amountSchema,
  dailySpent: amountSchema.optional(),
  weeklySpent: amountSchema,
  totalSpent: amountSchema,
  policy: policyOutput,
  synchronized: z.boolean(),
  keyBinding: z.object({ type: z.enum(["signed", "legacy"]), policyVersion: z.number().int(),
    issuedAt: z.number().int().optional(), expiresAt: z.number().int().optional() }).optional(),
});

export const statsOutput = z.object({
  vaultId: vaultAddress,
  totalRequests: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  settledCount: z.number().int().nonnegative(),
  settledVolume: amountSchema,
  averageSettled: amountSchema,
  successRate: z.number().min(0).max(100),
  last30Days: z.object({ requests: z.number().int().nonnegative(), settledVolume: amountSchema }),
  latestRequestAt: z.iso.datetime().optional(),
});

export const preflightOutput = z.object({
  ready: z.boolean(),
  recipient: z.string(),
  amount: amountSchema,
  amountUnits: z.string().regex(/^\d+$/),
  allowlisted: z.boolean(),
  recipientReady: z.boolean(),
  balance: amountSchema,
  perPaymentRemaining: amountSchema,
  policyVersion: z.number().int().positive(),
  destination: z.object({ domain: z.number().int(), chain: z.string(), label: z.string(),
    family: z.string(), address: z.string() }).optional(),
  destinationChain: z.string().optional(),
  destinationLabel: z.string().optional(),
  issues: z.array(z.object({ code: z.string(), message: z.string() })),
});

export const chainsOutput = z.object({ chains: z.array(z.object({
  domain: z.number().int(), chain: z.string(), label: z.string(), family: z.string(), spendEnabled: z.boolean(),
})) });

export const safePolicyOutput = z.object({
  vaultId: vaultAddress, agentId: vaultAddress, name: z.string(), settlementChain: z.string(), token: z.string(),
  backend: z.string(), policyVersion: z.number().int().positive(),
  binding: z.object({ type: z.enum(["signed", "legacy"]), policyVersion: z.number().int(),
    issuedAt: z.iso.datetime().optional(), expiresAt: z.iso.datetime().optional(),
    boundToAgent: z.boolean(), boundToTreasury: z.boolean(), boundToSettlementChain: z.boolean(), boundToToken: z.boolean() }),
  supportedChains: z.array(z.object({ domain: z.number().int(), chain: z.string(), label: z.string(),
    family: z.string(), spendEnabled: z.boolean() })),
  warnings: z.array(z.string()),
});

export const balanceOutput = z.object({
  vaultId: vaultAddress, settlementChain: z.string(), token: z.string(), tokenSymbol: z.string(),
  balance: amountSchema, balanceUnits: z.string(), weeklySpent: amountSchema, weeklyCap: amountSchema,
  weeklyRemaining: amountSchema, perTransactionCap: amountSchema, dailySpent: amountSchema.optional(),
  policyVersion: z.number().int().positive(), readyToSpend: z.boolean(),
  blockers: z.array(z.object({ code: z.string(), message: z.string() })),
});

export const configOutput = z.object({
  network: z.string(),
  networkPassphrase: z.string(),
  rpcUrl: z.string(),
  usdcIssuer: z.string(),
  usdcContract: z.string(),
  executor: z.string(),
  fullOrbit: z.record(z.string(), z.unknown()).optional(),
}).passthrough();

export const errorHelpOutput = z.object({
  code: z.string(),
  status: z.number().int(),
  meaning: z.string(),
  recovery: z.string(),
});

export const errorCatalogEntry = errorHelpOutput.omit({ code: true });

export const historyOutput = z.array(paymentOutput);
export const successOutput = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
