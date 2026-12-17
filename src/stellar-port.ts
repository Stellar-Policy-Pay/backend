import type { Payment, Policy, StellarJournal, VaultSnapshot, X402Authorization, X402RecoveryCursor } from './domain.js';

export type { StellarJournal } from './domain.js';

export interface Settlement {
  readonly executor: string;
  snapshot(vaultId: string): Promise<VaultSnapshot>;
  assertRecipientReady?(recipient: string): Promise<void>;
  preparePayment(payment: Payment): Promise<StellarJournal>;
  send(journal: StellarJournal): Promise<void>;
  inspectPayment(payment: Payment, journal: StellarJournal): Promise<'missing' | 'failed' | 'settled' | 'verification_failed'>;
  prepareX402?(payment: Payment): Promise<X402Authorization>;
  inspectX402?(payment: Payment, transactionHash: string): Promise<'missing' | 'settled' | 'verification_failed'>;
  recoverX402?(payment: Payment): Promise<string | X402RecoveryCursor | undefined>;
}

export interface StellarConfig {
  network: 'stellar:testnet';
  networkPassphrase: string;
  rpcUrl: string;
  usdcIssuer: string;
  usdcContract: string;
  executor: string;
}

export type OwnerIntent = { type: 'setup'; name: string; policy: Policy } |
  { type: 'configure'; vaultId: string; policy: Policy; expectedVersion: number; v3?: boolean } |
  { type: 'pause' | 'revoke'; vaultId: string; expectedVersion: number } |
  { type: 'fund'; vaultId: string; amountUnits: string } |
  { type: 'withdraw'; vaultId: string; amountUnits: string } |
  { type: 'bridge_withdraw'; vaultId: string; transferId: string; amountUnits: string; destinationDomain: number;
    mintRecipient: string; maxFeeUnits: string; validUntil: number } |
  { type: 'rotate_executor'; vaultId: string; executor: string; expectedVersion: number };

export interface OwnerPreparation {
  xdr: string;
  hash: string;
  vaultId: string;
  maxTime: number;
  preparedLedger: number;
  authEntry?: string;
}

export interface OwnerChain {
  readonly config: StellarConfig;
  readonly supportsV3?: boolean;
  snapshot(vaultId: string): Promise<VaultSnapshot>;
  assertRecipientReady?(recipient: string): Promise<void>;
  prepareOwner(owner: string, intent: OwnerIntent): Promise<OwnerPreparation>;
  validateOwnerSignature(owner: string, preparation: OwnerPreparation, signedXdr: string): StellarJournal;
  signSponsoredOwner?(owner: string, preparation: OwnerPreparation, signedAuthEntry: string): Promise<StellarJournal>;
  send(journal: StellarJournal): Promise<void>;
  inspectOwner(journal: StellarJournal): Promise<'missing' | 'failed' | 'confirmed' | 'verification_failed'>;
}

export interface PasskeyChain extends Pick<OwnerChain, 'send' | 'inspectOwner'> {
  readonly deployerAddress: string;
  prepareAccount(credentialId: string, publicKey: Uint8Array): Promise<{address: string; journal: StellarJournal}>;
  accountAddress(credentialId: string): string;
}
