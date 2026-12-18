import { z } from 'zod';
import { opaqueId } from './auth.js';
import { AppError, accountAddress, amountSchema, amountUnits, displayAmount, hashText, parse, parsePolicy, paymentView, policyShape, vaultAddress,
  sameDestinations, samePolicy, secret, type Policy, type StellarJournal, type Vault, type VaultSnapshot } from './domain.js';
import { getCctpRoute } from './bridge/registry.js';
import { assertVaultIdentity, ownedVault } from './payments.js';
import { assertStorageCapacity, prune, sponsorBusy, type AtomicStore, type OwnerOperation, type State } from './store.js';
import type { OwnerChain, OwnerIntent } from './stellar-port.js';

const setupSchema = z.strictObject({ name: z.string().trim().min(1).max(80), ...policyShape });
const actionSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('fund'), amount: amountSchema }),
  z.strictObject({ type: z.literal('withdraw'), amount: amountSchema }),
  z.strictObject({ type: z.literal('configure'), ...policyShape, expectedVersion: z.number().int().min(1).max(0xffff_ffff).optional() }),
  z.strictObject({ type: z.literal('pause') }),
  z.strictObject({ type: z.literal('revoke') }),
  z.strictObject({ type: z.literal('rotate_executor'), executor: accountAddress }),
]);
const signature = z.string().min(1).max(128_000);
const confirmationSchema = z.union([
  z.strictObject({ id: opaqueId, signedXdr: signature }),
  z.strictObject({ id: opaqueId, signedAuthEntry: signature }),
]);

const statusOf = (snapshot: VaultSnapshot) => !snapshot.active ? 'revoked' as const : snapshot.paused ? 'paused' as const : 'active' as const;
const sponsorRetry = () => new AppError('SPONSOR_BUSY', 'The Stellar fee sponsor is handling another action. Retry this authorization.', 503);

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
    let state = await this.store.read();
    let vault = ownedVault(state, owner, initial.id);
    assertVaultIdentity(vault, snapshot);
    if (snapshot.policyVersion > vault.policyVersion && samePolicy(vault.policy, snapshot.policy) &&
        sameDestinations(vault.policy.destinations, snapshot.bridgeDestinations)) {
      state = await this.store.update(current => {
        const active = current.vaults.find(entry => entry.id === vaultId && entry.owner === owner);
        if (!active || active.policyVersion >= snapshot.policyVersion || !samePolicy(active.policy, snapshot.policy) ||
            !sameDestinations(active.policy.destinations, snapshot.bridgeDestinations)) return current;
        return { ...current, vaults: current.vaults.map(entry => entry.id === vaultId
          ? { ...entry, policyVersion: snapshot.policyVersion } : entry) };
      });
      vault = ownedVault(state, owner, vaultId);
    }
    const textAvailable = snapshot.policy.mandateHash === vault.policy.mandateHash;
    const synchronized = snapshot.policyVersion === vault.policyVersion && samePolicy(vault.policy, snapshot.policy) &&
      sameDestinations(vault.policy.destinations, snapshot.bridgeDestinations);
    return {
      agent: { vaultId, name: vault.name, status: statusOf(snapshot) },
      policy: {
        mandate: textAvailable ? vault.policy.mandate : '', textAvailable, synchronized,
        version: snapshot.policyVersion, recipients: snapshot.policy.recipients,
        perPayment: displayAmount(snapshot.policy.perPaymentUnits), weekly: displayAmount(snapshot.policy.weeklyUnits),
        ...(snapshot.policy.dailyUnits ? { daily: displayAmount(snapshot.policy.dailyUnits) } : {}),
        lifetime: displayAmount(snapshot.policy.lifetimeUnits), validUntil: new Date(snapshot.policy.validUntil * 1000).toISOString(),
        destinations: destinationViews(vault.policy, snapshot),
        bridgeEnabled: snapshot.bridgeDestinations !== undefined,
      },
      balance: displayAmount(snapshot.balance), weeklySpent: displayAmount(snapshot.weeklySpent), totalSpent: displayAmount(snapshot.totalSpent),
      ...(snapshot.dailySpent ? { dailySpent: displayAmount(snapshot.dailySpent) } : {}),
      payments: state.payments.filter(entry => entry.vaultId === vaultId).toReversed().map(entry => paymentView(entry, true)),
    };
  }

  async setup(owner: string, input: unknown) {
    const { name, ...rawPolicy } = parse(setupSchema, input);
    const policy = parsePolicy(rawPolicy, this.now());
    if (policy.destinations?.length && !this.stellar.supportsV3)
      throw new AppError('CCTP_VAULT_UPGRADE_REQUIRED', 'Cross-chain destinations require the V3 vault contract. Enable V3 before creating a CCTP-enabled vault.', 409);
    this.requireBudgetVersion(Boolean(this.stellar.supportsV3) || vaultAddress.safeParse(owner).success, policy.dailyUnits);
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
      if (action.expectedVersion !== undefined && action.expectedVersion !== snapshot.policyVersion)
        throw new AppError('POLICY_CHANGED', 'The vault policy changed. Reopen the form to start from the current policy.', 409);
      const policy = parsePolicy(action, this.now());
      const bridgeEnabled = snapshot.bridgeDestinations !== undefined;
      if (policy.destinations?.length && !bridgeEnabled)
        throw new AppError('CCTP_VAULT_UPGRADE_REQUIRED', 'This vault was created before cross-chain destinations were supported. Create a new vault on the current contract version, then move the balance there.', 409);
      this.requireBudgetVersion(snapshot.policy.dailyUnits !== undefined, policy.dailyUnits);
      return this.prepare(owner, { type: 'configure', vaultId, policy, expectedVersion: snapshot.policyVersion,
        v3: bridgeEnabled });
    }
    if (action.type === 'fund' || action.type === 'withdraw')
      return this.prepare(owner, { type: action.type, vaultId, amountUnits: amountUnits(action.amount) });
    return this.prepare(owner, { ...action, vaultId, expectedVersion: snapshot.policyVersion });
  }

  private requireBudgetVersion(versionTwo: boolean, dailyUnits: string | undefined) {
    if (versionTwo !== !!dailyUnits)
      throw new AppError('INVALID_BUDGET', versionTwo ? 'Set a daily budget for this vault.' : 'Daily budgets require a passkey vault.');
  }

  async prepareBridge(owner: string, intent: Extract<OwnerIntent, {type: 'bridge_withdraw'}>) {
    const vault = ownedVault(await this.store.read(), owner, intent.vaultId);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertVaultIdentity(vault, snapshot);
    if (!vaultAddress.safeParse(owner).success || !snapshot.policy.dailyUnits)
      throw new AppError('BRIDGE_REQUIRES_PASSKEY', 'Create a passkey vault for cross-chain withdrawals.', 409);
    return this.prepare(owner, intent);
  }

  private async prepare(owner: string, intent: OwnerIntent) {
    const id = intent.type === 'bridge_withdraw'
      ? Buffer.from(hashText(JSON.stringify(['bridge-owner-operation', owner, intent.transferId])).slice(2), 'hex').toString('base64url')
      : secret();
    const bridge = intent.type === 'bridge_withdraw';
    const existing = bridge ? (await this.store.read()).operations.find(item => item.id === id && item.owner === owner) : undefined;
    if (existing) return this.prepared(existing);
    const preparation = await this.stellar.prepareOwner(owner, intent);
    const now = this.now();
    const saved = await this.store.update(state => {
      if (intent.type !== 'setup') ownedVault(state, owner, intent.vaultId);
      const current = prune(state, now);
      if (bridge && current.operations.some(item => item.id === id && item.owner === owner)) return current;
      if (current.operations.some(item => item.owner === owner && item.status === 'pending'))
        throw new AppError('OWNER_TRANSACTION_PENDING', 'Wait for your previous Stellar transaction to confirm.', 409);
      const operations = current.operations.filter(item => item.owner !== owner || item.status !== 'prepared');
      const next: State = { ...current, operations: [...operations, { id, owner, intent, preparation, createdAt: now, status: 'prepared' }] };
      assertStorageCapacity(next);
      return next;
    });
    return this.prepared(ownedOperation(saved, owner, id));
  }

  private prepared({ id, preparation }: OwnerOperation) {
    return { id, xdr: preparation.xdr, ...(preparation.authEntry ? { authEntry: preparation.authEntry } : {}) };
  }

  async confirm(owner: string, input: unknown) {
    const proof = parse(confirmationSchema, input);
    const { id } = proof;
    const initial = await this.store.read();
    const first = ownedOperation(initial, owner, id);
    const supplied = 'signedAuthEntry' in proof ? proof.signedAuthEntry : proof.signedXdr;
    const digest = hashText(supplied);
    if (first.signedDigest) {
      this.assertDigest(first, digest);
      return this.resumeSubmitted(first);
    }
    const sponsored = first.preparation.authEntry !== undefined;
    if (sponsored !== ('signedAuthEntry' in proof))
      throw new AppError('INVALID_OWNER_AUTH', 'Use the signer type requested for this owner action.');
    if (sponsored && !this.stellar.signSponsoredOwner)
      throw new AppError('PASSKEY_UNAVAILABLE', 'Sponsored Stellar vault actions are unavailable.', 503);
    const sponsorRevision = initial.sponsorRevision ?? 0;
    if (sponsored && sponsorBusy(initial)) throw sponsorRetry();
    let journal: StellarJournal;
    try {
      journal = sponsored ? await this.stellar.signSponsoredOwner!(owner, first.preparation, supplied)
        : this.stellar.validateOwnerSignature(owner, first.preparation, supplied);
    } catch (error) {
      const persisted = ownedOperation(await this.store.read(), owner, id);
      if (!persisted.signedDigest) throw error;
      this.assertDigest(persisted, digest);
      return this.resumeSubmitted(persisted);
    }
    const saved = await this.store.update(state => {
      const current = ownedOperation(state, owner, id);
      if (current.signedDigest) { this.assertDigest(current, digest); return state; }
      if (current.preparation.maxTime * 1000 <= this.now())
        throw new AppError('PREPARATION_EXPIRED', 'Prepare the transaction again. Its signing window expired.', 409);
      if (state.operations.some(item => item.id !== id && item.owner === owner && item.status === 'pending'))
        throw new AppError('OWNER_TRANSACTION_PENDING', 'Wait for your previous Stellar transaction to confirm.', 409);
      // Signing fetched the sponsor sequence before simulation. A completed claim can leave a stale sequence.
      if (sponsored && (sponsorBusy(state) || (state.sponsorRevision ?? 0) !== sponsorRevision)) throw sponsorRetry();
      const next: State = { ...state, ...(sponsored ? { sponsorRevision: sponsorRevision + 1 } : {}),
        operations: state.operations.map(item => item.id === id
        ? { ...item, journal, ...(item.intent.type === 'bridge_withdraw' ? { transactionHash: journal.hash } : {}),
          signedDigest: digest, status: 'pending', pollAt: this.now() + 8000 } : item) };
      assertStorageCapacity(next);
      return next;
    });
    const operation = ownedOperation(saved, owner, id);
    if (operation.status === 'pending' && operation.journal) {
      try { await this.stellar.send(operation.journal); }
      catch { this.report(id, 'STELLAR_BROADCAST_PENDING'); }
    }
    return this.result(operation);
  }

  private async resumeSubmitted(operation: OwnerOperation) {
    if (operation.status !== 'pending') return this.result(operation);
    const current = await this.reconcile(operation).catch(() => {
      this.report(operation.id, 'OWNER_RECONCILIATION_PENDING');
      return operation;
    });
    return this.result(current);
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
    return { status: operation.status === 'confirmed' ? 'confirmed' as const : 'pending' as const, vaultId: operation.preparation.vaultId,
      ...(operation.intent.type === 'bridge_withdraw' ? { bridgeTransferId: operation.intent.transferId } : {}) };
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
    const snapshot = outcome === 'confirmed' && intent.type !== 'fund' && intent.type !== 'withdraw' && intent.type !== 'bridge_withdraw'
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
    const matches = samePolicy(snapshot.policy, intent.policy) &&
      sameDestinations(intent.policy.destinations, snapshot.bridgeDestinations);
    if (existing || (!superseded && (!matches || status !== 'active'))) return undefined;
    const vault = { id: vaultId, name: intent.name, owner, policy: intent.policy, policyVersion: matches ? snapshot.policyVersion : targetVersion, status };
    assertVaultIdentity(vault, snapshot);
    return vault;
  }
  if (!existing) return undefined;
  assertVaultIdentity(existing, snapshot);
  if (intent.type === 'configure') {
    const matches = samePolicy(snapshot.policy, intent.policy) &&
      sameDestinations(intent.policy.destinations, snapshot.bridgeDestinations);
    if (!superseded && (!matches || status !== 'active')) return undefined;
    return matches ? { ...existing, policy: intent.policy, policyVersion: snapshot.policyVersion, status }
      : { ...existing, status };
  }
  const actionMatches = (intent.type !== 'pause' || snapshot.paused) && (intent.type !== 'revoke' || !snapshot.active) &&
    (intent.type !== 'rotate_executor' || intent.executor === snapshot.executor);
  if (!superseded && !actionMatches) return undefined;
  return { ...existing, status, policyVersion: samePolicy(snapshot.policy, existing.policy) ? snapshot.policyVersion : existing.policyVersion };
}

export function destinationViews(policy: Policy, snapshot: Pick<VaultSnapshot, 'bridgeDestinations'>) {
  if (!snapshot.bridgeDestinations?.length) return [];
  return snapshot.bridgeDestinations.map(({ domain, recipient }) => {
    const route = getCctpRoute(domain);
    const local = policy.destinations?.find(item => item.domain === domain && item.bytes32.toLowerCase() === recipient.toLowerCase());
    return {
      domain,
      chain: route?.slug ?? local?.chain ?? String(domain),
      label: route?.label ?? local?.label ?? String(domain),
      family: route?.family ?? local?.family ?? 'evm',
      address: local?.address ?? (route?.family === 'evm' ? `0x${recipient.slice(-40).toLowerCase()}` : recipient.toLowerCase()),
    };
  });
}
