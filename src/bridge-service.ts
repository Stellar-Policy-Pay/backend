import { z } from 'zod';
import type { Hex } from 'viem';
import { AppError, amountSchema, amountUnits, hash32, hashText, parse, secret } from './domain.js';
import { ownedVault } from './payments.js';
import type { OwnerOperations } from './owner.js';
import { assertStorageCapacity, type AtomicStore, type State } from './store.js';
import {
  CCTP_TESTNET_ROUTES, CctpError, STELLAR_CCTP_DOMAIN, normalizeTransactionHash, prepareDeposit,
  prepareDestinationMint, prepareWithdrawal, requireCctpRoute, resolveSourceBurn,
  type CctpIntent, type CctpIrisClient, type CctpMintSubmission, type CctpPreparedDeposit, type CctpQuote,
  type CctpRelayer, type CctpVerifiedAttestation,
} from './bridge/index.js';

const pollDelay = 8000;
const preparationLife = 300_000;
const bridgeLease = 120_000;
const fields = { domain: z.number().int().nonnegative(), amount: amountSchema, idempotencyKey: z.string().trim().min(1).max(128) };
const externalAddress = z.string().trim().min(1).max(128);
const requestSchema = z.discriminatedUnion('direction', [
  z.strictObject({ ...fields, direction: z.literal('deposit'), sourceAddress: externalAddress }),
  z.strictObject({ ...fields, direction: z.literal('withdraw'), recipient: externalAddress }),
]);

export interface BridgeTransfer {
  id: Hex;
  inputHash: string;
  vaultId: string;
  direction: 'deposit' | 'withdraw';
  domain: number;
  amount: string;
  status: 'awaiting_signature' | 'awaiting_attestation' | 'minting' | 'complete' | 'failed' | 'verification_failed';
  intent: CctpIntent;
  quote: CctpQuote;
  deposit?: CctpPreparedDeposit;
  createdAt: number;
  validUntil?: number;
  sourceTransactionHash?: string;
  destinationTransactionHash?: string;
  attestation?: CctpVerifiedAttestation;
  mintSubmission?: CctpMintSubmission;
  error?: string;
  retryAt?: number;
  failures?: number;
}

interface Options {
  ready: ReadonlySet<string>;
  iris: CctpIrisClient;
  relayer: CctpRelayer;
  owners?: OwnerOperations;
  now?: () => number;
  report?: (id: string, code: string) => void;
}

function ownedTransfer(state: State, owner: string, vaultId: string, transferId: string) {
  ownedVault(state, owner, vaultId);
  const id = parse(hash32, transferId);
  const transfer = state.bridgeTransfers?.find(item => item.id === id && item.vaultId === vaultId);
  if (!transfer) throw new AppError('BRIDGE_TRANSFER_NOT_FOUND', 'This bridge transfer was not found.', 404);
  return transfer;
}

function withdrawalOperation(state: State, transfer: BridgeTransfer) {
  return state.operations.find(operation => operation.intent.type === 'bridge_withdraw' &&
    operation.intent.transferId === transfer.id && operation.preparation.vaultId === transfer.vaultId);
}

function unsignedWithdrawalExpired(transfer: BridgeTransfer, operation: ReturnType<typeof withdrawalOperation>, now: number) {
  if (operation && operation.status !== 'prepared') return false;
  const expires = Math.min(transfer.validUntil ?? 0, operation?.preparation.maxTime ?? Infinity);
  return expires * 1000 <= now;
}

function withdrawalProgress(transfer: BridgeTransfer, operation: ReturnType<typeof withdrawalOperation>, now: number): Partial<BridgeTransfer> {
  if (operation?.status === 'failed' || operation?.status === 'verification_failed')
    return { status: operation.status, error: 'STELLAR_WITHDRAWAL_FAILED', sourceTransactionHash: operation.transactionHash };
  if (operation?.status === 'pending' || operation?.status === 'confirmed')
    return { status: 'awaiting_attestation', sourceTransactionHash: operation.transactionHash ?? operation.journal?.hash };
  return unsignedWithdrawalExpired(transfer, operation, now) ? { status: 'failed', error: 'CCTP_QUOTE_EXPIRED' } : {};
}

function view(transfer: BridgeTransfer, state: State, now: number) {
  const route = requireCctpRoute(transfer.domain);
  const preparingWithdrawal = transfer.direction === 'withdraw' && transfer.status === 'awaiting_signature';
  const operation = preparingWithdrawal ? withdrawalOperation(state, transfer) : undefined;
  const progress = preparingWithdrawal ? withdrawalProgress(transfer, operation, now) : {};
  const { id, vaultId, direction, domain, amount, status, quote, deposit, sourceTransactionHash, destinationTransactionHash, error } = {
    ...transfer, ...progress,
  };
  const ownerOperation = status === 'awaiting_signature' && operation?.status === 'prepared' && operation.preparation.authEntry ? {
    id: operation.id, xdr: operation.preparation.xdr, authEntry: operation.preparation.authEntry,
    mintRecipient: transfer.intent.mintRecipient, maxFeeUnits: String(BigInt(transfer.quote.maxFeeUnits) * 10n),
    validUntil: transfer.validUntil,
  } : undefined;
  const stellar = requireCctpRoute(STELLAR_CCTP_DOMAIN);
  const sourceExplorer = direction === 'deposit' ? route.transactionExplorer : stellar.transactionExplorer;
  const destinationExplorer = direction === 'deposit' ? stellar.transactionExplorer : route.transactionExplorer;
  return {
    id, vaultId, direction, domain, amount, status, quote, deposit, ownerOperation,
    destinationAddress: transfer.intent.destinationAddress,
    sourceTransactionHash, destinationTransactionHash, error,
    ...(sourceTransactionHash ? { sourceExplorerUrl: sourceExplorer.replace('{hash}', encodeURIComponent(sourceTransactionHash)) } : {}),
    ...(destinationTransactionHash ? { destinationExplorerUrl: destinationExplorer.replace('{hash}', encodeURIComponent(destinationTransactionHash)) } : {}),
  };
}

export class BridgeTransfers {
  private readonly now: () => number;
  constructor(private readonly store: AtomicStore, private readonly options: Options) {
    this.now = options.now ?? Date.now;
  }

  private ready(source: number, destination: number) {
    return this.options.ready.has(`${source}-${destination}`) && this.options.relayer.supports(destination) &&
      requireCctpRoute(source).availability === 'configured' && requireCctpRoute(destination).availability === 'configured';
  }

  routes() {
    return { routes: CCTP_TESTNET_ROUTES.filter(route => route.domain !== STELLAR_CCTP_DOMAIN).map(route => ({
      ...route, depositEnabled: this.ready(route.domain, STELLAR_CCTP_DOMAIN),
      withdrawEnabled: !!this.options.owners && this.ready(STELLAR_CCTP_DOMAIN, route.domain),
    })) };
  }

  spendReady(domain: number) {
    return domain !== STELLAR_CCTP_DOMAIN && this.ready(STELLAR_CCTP_DOMAIN, domain);
  }

  async quoteSpend(destinationDomain: number, amount6: string): Promise<CctpQuote> {
    if (!this.spendReady(destinationDomain))
      throw new AppError('CCTP_ROUTE_UNAVAILABLE', 'Cross-chain agent payments to this destination are not enabled.', 409);
    return this.options.iris.quoteStandard(STELLAR_CCTP_DOMAIN, destinationDomain, amount6);
  }

  async list(owner: string, vaultId: string) {
    const state = await this.store.read();
    ownedVault(state, owner, vaultId);
    const now = this.now();
    return (state.bridgeTransfers ?? []).filter(item => item.vaultId === vaultId).toReversed().map(item => view(item, state, now));
  }

  async get(owner: string, vaultId: string, id: string) {
    const state = await this.store.read();
    return view(ownedTransfer(state, owner, vaultId, id), state, this.now());
  }

  async create(owner: string, vaultId: string, raw: unknown) {
    const input = parse(requestSchema, raw);
    const { direction, domain, amount, idempotencyKey } = input;
    const state = await this.store.read();
    const vault = ownedVault(state, owner, vaultId);
    if (!vault.policy.dailyUnits) throw new AppError('BRIDGE_REQUIRES_PASSKEY', 'Create a passkey vault to use cross-chain funding.', 409);
    const id = hashText(JSON.stringify(['cctp-v2', vaultId, idempotencyKey])) as Hex;
    const inputHash = hashText(JSON.stringify(input));
    const prior = state.bridgeTransfers?.find(item => item.id === id);
    if (prior) return this.preparedView(owner, vaultId, id, inputHash);
    const source = direction === 'deposit' ? domain : STELLAR_CCTP_DOMAIN;
    const destination = direction === 'deposit' ? STELLAR_CCTP_DOMAIN : domain;
    if (source === destination || !this.ready(source, destination) || (direction === 'withdraw' && !this.options.owners))
      throw new AppError('CCTP_ROUTE_UNAVAILABLE', 'This Testnet bridge direction is still being verified.', 409);
    const units = BigInt(amountUnits(amount));
    if (units % 10n !== 0n) throw new AppError('CCTP_PRECISION', 'CCTP amounts use up to six decimal places.');
    const quote = await this.options.iris.quoteStandard(source, destination, String(units / 10n));
    const base = { amountUnits: quote.amountUnits, maxFeeUnits: quote.maxFeeUnits };
    const deposit = input.direction === 'deposit'
      ? prepareDeposit({ ...base, sourceDomain: domain, sourceAddress: input.sourceAddress, vaultAddress: vaultId, transferId: id })
      : undefined;
    const withdrawal = input.direction === 'withdraw'
      ? prepareWithdrawal({ ...base, sourceAddress: vaultId, destinationDomain: domain, recipient: input.recipient }) : undefined;
    if (withdrawal) await this.options.relayer.validateWithdrawalRecipient?.(domain, withdrawal.intent.destinationAddress);
    const now = this.now();
    const transfer: BridgeTransfer = {
      id, vaultId, inputHash, direction, domain, amount, status: 'awaiting_signature', quote, intent: (deposit ?? withdrawal)!.intent,
      ...(deposit ? { deposit } : { validUntil: Math.floor((now + preparationLife) / 1000) }), createdAt: now,
    };
    await this.store.update(state => {
      ownedVault(state, owner, vaultId);
      if (state.bridgeTransfers?.some(item => item.id === id)) return state;
      const next = { ...state, bridgeTransfers: [...(state.bridgeTransfers ?? []), transfer] };
      assertStorageCapacity(next);
      return next;
    });
    return this.preparedView(owner, vaultId, id, inputHash);
  }

  private async preparedView(owner: string, vaultId: string, id: string, inputHash: string) {
    const state = await this.store.read();
    const transfer = ownedTransfer(state, owner, vaultId, id);
    if (transfer.inputHash !== inputHash) throw new AppError('IDEMPOTENCY_CONFLICT', 'This idempotency key is already used for another transfer.', 409);
    const now = this.now();
    if (transfer.direction !== 'withdraw' || transfer.status !== 'awaiting_signature') return view(transfer, state, now);
    const operation = withdrawalOperation(state, transfer);
    if (unsignedWithdrawalExpired(transfer, operation, now)) throw new AppError('CCTP_QUOTE_EXPIRED', 'Get a fresh withdrawal quote.', 409);
    if (operation) return view(transfer, state, now);
    await this.options.owners!.prepareBridge(owner, { type: 'bridge_withdraw', vaultId,
      transferId: transfer.id, mintRecipient: transfer.intent.mintRecipient, destinationDomain: transfer.domain,
      amountUnits: String(BigInt(transfer.quote.amountUnits) * 10n), maxFeeUnits: String(BigInt(transfer.quote.maxFeeUnits) * 10n),
      validUntil: transfer.validUntil! });
    return this.get(owner, vaultId, id);
  }

  async submit(owner: string, vaultId: string, id: string, input: unknown) {
    const { sourceTransactionHash } = parse(z.strictObject({ sourceTransactionHash: z.string().min(1).max(128) }), input);
    const state = await this.store.update(state => {
      const transfer = ownedTransfer(state, owner, vaultId, id);
      if (transfer.direction !== 'deposit') throw new AppError('CCTP_USE_PASSKEY', 'Approve this withdrawal with your passkey.');
      const source = normalizeTransactionHash(requireCctpRoute(transfer.domain).family, sourceTransactionHash);
      if (transfer.sourceTransactionHash === source) return state;
      if (transfer.sourceTransactionHash || transfer.status !== 'awaiting_signature')
        throw new AppError('CCTP_SOURCE_ALREADY_SAVED', 'This bridge transfer already tracks a source transaction.', 409);
      return replaceTransfer(state, transfer.id, { sourceTransactionHash: source, status: 'awaiting_attestation' });
    });
    return view(ownedTransfer(state, owner, vaultId, id), state, this.now());
  }

  needsWork(state: State) {
    return (state.bridgeTransfers ?? []).some(item => this.needsAdvance(state, item));
  }

  async needsWithdrawalWork(vaultId: string, transferId: string) {
    const state = await this.store.read();
    const transfer = state.bridgeTransfers?.find(item => item.id === transferId && item.vaultId === vaultId && item.direction === 'withdraw');
    return !!transfer && this.needsAdvance(state, transfer);
  }

  private needsAdvance(state: State, transfer: BridgeTransfer) {
    if (transfer.status === 'awaiting_attestation' || transfer.status === 'minting') return true;
    if (transfer.status !== 'awaiting_signature' || transfer.direction !== 'withdraw') return false;
    const operation = withdrawalOperation(state, transfer);
    return !!operation && operation.status !== 'prepared';
  }

  async runPending() {
    const token = secret();
    const state = await this.store.update(state => {
      const now = this.now();
      if (state.bridgeLease && state.bridgeLease.expiresAt > now) return state;
      return this.needsWork(state) ? { ...state, bridgeLease: { token, expiresAt: now + bridgeLease } } : state;
    });
    if (state.bridgeLease?.token !== token) return;
    try {
      const transfers = state.bridgeTransfers ?? [];
      const destinationsWithJournal = new Set(transfers.filter(item => item.status === 'minting' && item.mintSubmission)
        .map(item => item.intent.destinationDomain));
      const now = this.now();
      const transfer = transfers.filter(item => (item.retryAt ?? 0) <= now && this.needsAdvance(state, item) &&
        (item.status !== 'minting' || !!item.mintSubmission || !destinationsWithJournal.has(item.intent.destinationDomain)))
        .toSorted((left, right) => (left.retryAt ?? left.createdAt) - (right.retryAt ?? right.createdAt))[0];
      if (!transfer) return;
      try { await this.advance(state, transfer, token); }
      catch (error) {
        const failure = error instanceof AppError || error instanceof CctpError ? error : undefined;
        const code = failure?.code ?? 'CCTP_RETRY';
        this.options.report?.(transfer.id, code);
        const failures = (transfer.failures ?? 0) + 1;
        const patch: Partial<BridgeTransfer> = failure && failure.status < 500
          ? { status: 'verification_failed', error: failure.code }
          : { failures, retryAt: this.now() + Math.min(120_000, pollDelay * failures), error: code };
        await this.patch(transfer.id, token, patch);
      }
    } finally {
      await this.store.update(state => state.bridgeLease?.token === token ? { ...state, bridgeLease: undefined } : state);
    }
  }

  private async advance(state: State, transfer: BridgeTransfer, token: string) {
    const { id } = transfer;
    if (transfer.status === 'awaiting_signature') {
      const operation = withdrawalOperation(state, transfer);
      if (operation?.status === 'confirmed' && operation.transactionHash)
        return this.patch(id, token, { status: 'awaiting_attestation', sourceTransactionHash: operation.transactionHash });
      if (operation?.status === 'failed' || operation?.status === 'verification_failed')
        return this.patch(id, token, { status: operation.status, error: 'STELLAR_WITHDRAWAL_FAILED' });
      return this.wait(id, token);
    }
    if (transfer.status === 'awaiting_attestation') {
      const result = await resolveSourceBurn(this.options.iris, transfer.intent, transfer.sourceTransactionHash!);
      if (result.status === 'pending') return this.wait(id, token);
      return this.patch(id, token, { status: 'minting', attestation: result.attestation, retryAt: undefined, error: undefined });
    }
    const prepared = prepareDestinationMint(transfer.attestation!);
    if (!transfer.mintSubmission) {
      const mintSubmission = await this.options.relayer.prepareMint?.(prepared);
      if (!mintSubmission)
        throw new CctpError('CCTP_RELAY_JOURNAL_UNAVAILABLE', 'The destination relayer cannot save a mint journal.', 503);
      return this.patch(id, token, { mintSubmission, destinationTransactionHash: mintSubmission.transactionHash,
        retryAt: undefined, error: undefined });
    }
    const outcome = await this.options.relayer.reconcileMint(prepared, transfer.mintSubmission.transactionHash, transfer.mintSubmission);
    if (outcome.status === 'pending') {
      if (transfer.mintSubmission.signedTransaction && this.options.relayer.broadcastMint) {
        if (!await this.renewLease(token)) return;
        const mintSubmission = await this.options.relayer.broadcastMint(prepared, transfer.mintSubmission);
        return this.patch(id, token, { mintSubmission, retryAt: this.now() + pollDelay, error: undefined });
      }
      return this.wait(id, token);
    }
    if (outcome.status === 'failed') return this.patch(id, token, { mintSubmission: undefined, retryAt: this.now() + pollDelay });
    return this.patch(id, token, { status: outcome.status === 'confirmed' ? 'complete' : 'verification_failed',
      destinationTransactionHash: outcome.transactionHash, mintSubmission: undefined, retryAt: undefined, error: undefined });
  }

  private wait(id: string, token: string) { return this.patch(id, token, { retryAt: this.now() + pollDelay }); }

  private async renewLease(token: string) {
    const { bridgeLease: lease } = await this.store.update(state => {
      const now = this.now();
      if (state.bridgeLease?.token !== token || state.bridgeLease.expiresAt <= now) return state;
      return { ...state, bridgeLease: { token, expiresAt: now + bridgeLease } };
    });
    return lease?.token === token && lease.expiresAt > this.now();
  }

  private async patch(id: string, token: string, change: Partial<BridgeTransfer>) {
    await this.store.update(state => {
      if (state.bridgeLease?.token !== token || state.bridgeLease.expiresAt <= this.now()) return state;
      const attestation = change.attestation;
      if (attestation && state.bridgeTransfers?.some(item => item.id !== id && item.attestation?.nonce === attestation.nonce &&
          item.intent.sourceDomain === attestation.intent.sourceDomain))
        throw new AppError('CCTP_DUPLICATE_NONCE', 'This burn nonce is already tracked.', 409);
      return replaceTransfer(state, id, change);
    });
  }
}

function replaceTransfer(state: State, id: string, change: Partial<BridgeTransfer>): State {
  const next = { ...state, bridgeTransfers: (state.bridgeTransfers ?? []).map(item => item.id === id ? { ...item, ...change } : item) };
  assertStorageCapacity(next);
  return next;
}
