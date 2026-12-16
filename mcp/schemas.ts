import { z } from "zod";
import { amountSchema, hash32, recipientAddress, vaultAddress } from "../src/domain.js";

export const paymentOutput = z.object({
  id: hash32,
  vaultId: vaultAddress.optional(),
  treasuryId: vaultAddress,
  agentId: vaultAddress,
  recipient: recipientAddress,
  amount: amountSchema,
  amountUnits: z.string().regex(/^[1-9]\d*$/),
  service: z.string(),
  purpose: z.string(),
  policyVersion: z.number().int().positive(),
  status: z.enum([
    "queued", "evaluating", "awaiting_finality", "approved", "executing", "awaiting_settlement", "settled",
    "rejected", "needs_information", "expired", "failed", "verification_failed",
  ]),
  decision: z.enum(["approved", "rejected", "needs_information"]).optional(),
  genlayerHash: hash32.optional(),
  transactionHash: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  reason: z.string().optional(),
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});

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
  recipient: recipientAddress,
  amount: amountSchema,
  amountUnits: z.string().regex(/^\d+$/),
  allowlisted: z.boolean(),
  recipientReady: z.boolean(),
  balance: amountSchema,
  perPaymentRemaining: amountSchema,
  policyVersion: z.number().int().positive(),
  issues: z.array(z.object({ code: z.string(), message: z.string() })),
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

export const historyOutput = z.array(paymentOutput);
export const successOutput = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
