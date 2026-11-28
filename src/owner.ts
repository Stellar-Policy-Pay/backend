import { z } from 'zod';
import { opaqueId } from './auth.js';
import { AppError, accountAddress, amountSchema, amountUnits, displayAmount, hashText, parse, parsePolicy, paymentView, policyShape,
  samePolicy, secret, type Vault, type VaultSnapshot } from './domain.js';
import { assertVaultIdentity, ownedVault } from './payments.js';
import { assertStorageCapacity, prune, type AtomicStore, type OwnerOperation, type State } from './store.js';
import type { OwnerChain, OwnerIntent } from './stellar-port.js';

const setupSchema = z.strictObject({ name: z.string().trim().min(1).max(80), ...policyShape });
const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('fund'), amount: amountSchema }),
  z.strictObject({ type: z.literal('withdraw'), amount: amountSchema }),
  z.strictObject({ type: z.literal('configure'), ...policyShape }),
  z.strictObject({ type: z.literal('pause') }),
  z.strictObject({ type: z.literal('revoke') }),
  z.strictObject({ type: z.literal('rotate_executor'), executor: accountAddress }),
]);
const confirmationSchema = z.strictObject({ id: opaqueId, signedXdr: z.string().min(1).max(128_000) });

const statusOf = (snapshot: VaultSnapshot) => !snapshot.active ? 'revoked' as const : snapshot.paused ? 'paused' as const : 'active' as const;

function ownedOperation(state: State, owner: string, id: string): OwnerOperation {
  const operation = state.operations.find(entry => entry.id === id && entry.owner === owner);
  if (!operation) throw new AppError('OPERATION_NOT_FOUND', 'This owner transaction was not found.', 404);
  return operation;
}

export class OwnerOperations {
  constructor(
    private readonly store: AtomicStore,
    private readonly stellar: OwnerChain,
    private readonly now = Date.now,
    private readonly report: (reference: string, code: string) => void = () => {},
  ) {}

  async list(owner: string) {
    const vaults = (await this.store.read()).vaults.filter(vault => vault.owner === owner);
    return Promise.all(vaults.map(async vault => {
      let status = vault.status ?? 'active';
      const snapshot = await this.stellar.snapshot(vault.id).catch(() => {
        this.report(vault.id, 'STELLAR_SNAPSHOT_UNAVAILABLE');
        return undefined;
      });
      if (snapshot) { assertVaultIdentity(vault, snapshot); status = statusOf(snapshot); }
      return { vaultId: vault.id, name: vault.name, status };
    }));
  }

  async detail(owner: string, vaultId: string) {
    const initial = ownedVault(await this.store.read(), owner, vaultId);
    const snapshot = await this.stellar.snapshot(vaultId);
    const state = await this.store.read();
    const vault = ownedVault(state, owner, initial.id);
    assertVaultIdentity(vault, snapshot);
    const textAvailable = snapshot.policy.mandateHash === vault.policy.mandateHash;
    const synchronized = snapshot.policyVersion === vault.policyVersion && samePolicy(vault.policy, snapshot.policy);
    return {
      agent: { vaultId, name: vault.name, status: statusOf(snapshot) },
      policy: {
        mandate: textAvailable ? vault.policy.mandate : '', textAvailable, synchronized,
        version: snapshot.policyVersion, recipients: snapshot.policy.recipients,
        perPayment: displayAmount(snapshot.policy.perPaymentUnits), weekly: displayAmount(snapshot.policy.weeklyUnits),
        lifetime: displayAmount(snapshot.policy.lifetimeUnits), validUntil: new Date(snapshot.policy.validUntil * 1000).toISOString(),
      },
      balance: displayAmount(snapshot.balance), weeklySpent: displayAmount(snapshot.weeklySpent), totalSpent: displayAmount(snapshot.totalSpent),
      payments: state.payments.filter(entry => entry.vaultId === vaultId).toReversed().map(entry => paymentView(entry, true)),
    };
  }

  async setup(owner: string, input: unknown) {
    const { name, ...rawPolicy } = parse(setupSchema, input);
    const policy = parsePolicy(rawPolicy, this.now());
    if (owner === this.stellar.config.executor)
      throw new AppError('EXECUTOR_IS_OWNER', 'Use a wallet separate from the service executor.');
    return this.prepare(owner, { type: 'setup', name, policy });
  }

  async action(owner: string, vaultId: string, input: unknown) {
    const vault = ownedVault(await this.store.read(), owner, vaultId);
    const action = parse(actionSchema, input);
    const snapshot = await this.stellar.snapshot(vaultId);
    assertVaultIdentity(vault, snapshot);
    if (action.type === 'configure') {
      const policy = parsePolicy(action, this.now());
      return this.prepare(owner, { type: 'configure', vaultId, policy, expectedVersion: snapshot.policyVersion });
    }
    if (action.type === 'fund' || action.type === 'withdraw')
      return this.prepare(owner, { type: action.type, vaultId, amountUnits: amountUnits(action.amount) });
    return this.prepare(owner, { ...action, vaultId, expectedVersion: snapshot.policyVersion });
  }

  private async prepare(owner: string, intent: OwnerIntent) {
    const preparation = await this.stellar.prepareOwner(owner, intent);
    const id = secret();
    const now = this.now();
    await this.store.update(state => {
      if (intent.type !== 'setup') ownedVault(state, owner, intent.vaultId);
      const current = prune(state, now);
      if (current.operations.some(item => item.owner === owner && item.status === 'pending'))
        throw new AppError('OWNER_TRANSACTION_PENDING', 'Wait for your previous Stellar transaction to confirm.', 409);
      const operations = current.operations.filter(item => item.owner !== owner || item.status !== 'prepared');
      const next: State = { ...current, operations: [...operations, { id, owner, intent, preparation, createdAt: now, status: 'prepared' }] };
      assertStorageCapacity(next);
      return next;
    });
    return { id, xdr: preparation.xdr };
  }

  async confirm(owner: string, input: unknown) {
    const { id, signedXdr } = parse(confirmationSchema, input);
    const first = ownedOperation(await this.store.read(), owner, id);
    const digest = hashText(signedXdr);
    if (first.signedDigest) {
      this.assertDigest(first, digest);
      return this.result(first.status === 'pending' ? await this.reconcile(first) : first);
    }
    const journal = this.stellar.validateOwnerSignature(owner, first.preparation, signedXdr);
    const saved = await this.store.update(state => {
      const current = ownedOperation(state, owner, id);
      if (current.signedDigest) { this.assertDigest(current, digest); return state; }
      if (current.preparation.maxTime * 1000 <= this.now())
        throw new AppError('PREPARATION_EXPIRED', 'Prepare the transaction again. Its signing window expired.', 409);
      if (state.operations.some(item => item.id !== id && item.owner === owner && item.status === 'pending'))
        throw new AppError('OWNER_TRANSACTION_PENDING', 'Wait for your previous Stellar transaction to confirm.', 409);
      const next: State = { ...state, operations: state.operations.map(item => item.id === id
        ? { ...item, journal, signedDigest: digest, status: 'pending', pollAt: this.now() + 8000 } : item) };
      assertStorageCapacity(next);
      return next;
    });
    const operation = ownedOperation(saved, owner, id);
    if (operation.status === 'pending') {
      try { await this.stellar.send(journal); }
      catch { this.report(id, 'STELLAR_BROADCAST_PENDING'); }
    }
    return this.result(operation);
  }

  async runPending() {
    const operations = (await this.store.read()).operations.filter(item => item.status === 'pending' && (item.pollAt ?? 0) <= this.now())
      .toSorted((a, b) => (a.pollAt ?? 0) - (b.pollAt ?? 0)).slice(0, 8);
    await Promise.all(operations.map(async operation => {
      try { await this.reconcile(operation); }
      catch { this.report(operation.id, 'OWNER_RECONCILIATION_PENDING'); }
    }));
  }

  private assertDigest(operation: OwnerOperation, digest: string) {
    if (operation.signedDigest !== digest)
      throw new AppError('SIGNED_XDR_CHANGED', 'The signature differs from the saved Stellar transaction.', 409);
  }

  private result(operation: OwnerOperation) {
    if (operation.status === 'failed') throw new AppError('OWNER_TRANSACTION_FAILED', 'The Stellar transaction did not confirm. Prepare a new transaction.', 409);
    if (operation.status === 'verification_failed') throw new AppError('OWNER_VERIFICATION_FAILED', 'The Stellar receipt does not prove the requested action.', 409);
    return { status: operation.status === 'confirmed' ? 'confirmed' as const : 'pending' as const, vaultId: operation.preparation.vaultId };
  }

  private async reconcile(operation: OwnerOperation): Promise<OwnerOperation> {
    const journal = operation.journal!;
    const { id, owner, preparation, intent } = operation;
    await this.store.update(state => ({ ...state, operations: state.operations.map(item => item.id === id && item.status === 'pending'
      ? { ...item, pollAt: this.now() + 8000 } : item) }));
    const outcome = await this.stellar.inspectOwner(journal);
    if (outcome === 'missing') {
      try { await this.stellar.send(journal); }
      catch { this.report(id, 'STELLAR_BROADCAST_PENDING'); }
      return operation;
    }
    const snapshot = outcome === 'confirmed' && intent.type !== 'fund' && intent.type !== 'withdraw'
      ? await this.stellar.snapshot(preparation.vaultId) : undefined;
    const saved = await this.store.update(state => {
      const current = ownedOperation(state, owner, id);
      if (current.status !== 'pending') return state;
      let vaults = state.vaults;
      if (outcome === 'confirmed' && snapshot) {
        const updated = transitionVault(current, snapshot, state);
        if (!updated) return finish(state, current, 'verification_failed');
        vaults = [...vaults.filter(item => item.id !== updated.id), updated];
      }
      return finish({ ...state, vaults }, current, outcome);
    });
    return ownedOperation(saved, owner, id);
  }
}

function finish(state: State, operation: OwnerOperation, status: 'confirmed' | 'failed' | 'verification_failed'): State {
  return { ...state, operations: state.operations.map(item => item.id === operation.id
    ? { ...item, status, preparation: { ...item.preparation, xdr: '' }, journal: undefined, pollAt: undefined } : item) };
}

function transitionVault(operation: OwnerOperation, snapshot: VaultSnapshot, state: State): Vault | undefined {
  const { owner, intent, preparation: { vaultId } } = operation;
  const status = statusOf(snapshot);
  const existing = state.vaults.find(item => item.id === vaultId);
  if (snapshot.owner !== owner) return undefined;

  const targetVersion = intent.type === 'setup' ? 1 : 'expectedVersion' in intent ? intent.expectedVersion + 1 : 0;
  if (snapshot.policyVersion < targetVersion || snapshot.policyVersion < (existing?.policyVersion ?? 0))
    throw new AppError('STELLAR_SNAPSHOT_PENDING', 'Stellar has not returned the post-transaction vault state yet.', 503);
  const superseded = snapshot.policyVersion > targetVersion;

  if (intent.type === 'setup') {
    const matches = samePolicy(snapshot.policy, intent.policy);
    if (existing || (!superseded && (!matches || status !== 'active'))) return undefined;
    const vault = { id: vaultId, name: intent.name, owner, policy: intent.policy, policyVersion: matches ? snapshot.policyVersion : targetVersion, status };
    assertVaultIdentity(vault, snapshot);
    return vault;
  }
  if (!existing) return undefined;
  assertVaultIdentity(existing, snapshot);
  if (intent.type === 'configure') {
    const matches = samePolicy(snapshot.policy, intent.policy);
    if (!superseded && (!matches || status !== 'active')) return undefined;
    return matches ? { ...existing, policy: intent.policy, policyVersion: snapshot.policyVersion, status }
      : { ...existing, status };
  }
  const actionMatches = (intent.type !== 'pause' || snapshot.paused) && (intent.type !== 'revoke' || !snapshot.active) &&
    (intent.type !== 'rotate_executor' || intent.executor === snapshot.executor);
  if (!superseded && !actionMatches) return undefined;
  return { ...existing, status, policyVersion: samePolicy(snapshot.policy, existing.policy) ? snapshot.policyVersion : existing.policyVersion };
}
