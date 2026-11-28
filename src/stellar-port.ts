import type { Payment, Policy, StellarJournal, VaultSnapshot } from './domain.js';

export type { StellarJournal } from './domain.js';

export interface Settlement {
  readonly executor: string;
  snapshot(vaultId: string): Promise<VaultSnapshot>;
  preparePayment(payment: Payment): Promise<StellarJournal>;
  send(journal: StellarJournal): Promise<void>;
  inspectPayment(payment: Payment, journal: StellarJournal): Promise<'missing' | 'failed' | 'settled' | 'verification_failed'>;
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
  { type: 'configure'; vaultId: string; policy: Policy; expectedVersion: number } |
  { type: 'pause' | 'revoke'; vaultId: string; expectedVersion: number } |
  { type: 'fund'; vaultId: string; amountUnits: string } |
  { type: 'withdraw'; vaultId: string; amountUnits: string } |
  { type: 'rotate_executor'; vaultId: string; executor: string; expectedVersion: number };

export interface OwnerPreparation {
  xdr: string;
  hash: string;
  vaultId: string;
  maxTime: number;
  preparedLedger: number;
}

export interface OwnerChain {
  readonly config: StellarConfig;
  snapshot(vaultId: string): Promise<VaultSnapshot>;
  prepareOwner(owner: string, intent: OwnerIntent): Promise<OwnerPreparation>;
  validateOwnerSignature(owner: string, preparation: OwnerPreparation, signedXdr: string): StellarJournal;
  send(journal: StellarJournal): Promise<void>;
  inspectOwner(journal: StellarJournal): Promise<'missing' | 'failed' | 'confirmed' | 'verification_failed'>;
}
