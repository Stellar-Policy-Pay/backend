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
  createdAt: z.iso.datetime(),
  expiresAt: z.iso.datetime(),
});
export const historyOutput = z.array(paymentOutput);
export const successOutput = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
