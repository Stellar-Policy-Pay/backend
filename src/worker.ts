import { z } from 'zod';
import { AppError, NETWORK, hash32, pending, policyKey, secret, verdictSchema,
  type GovernanceJournal, type Payment, type PaymentBridgeState, type Vault } from './domain.js';
import { CctpError, prepareDestinationMint, prepareWithdrawal, resolveSourceBurn,
  type CctpIrisClient, type CctpRelayer } from './bridge/index.js';
import { STELLAR_CCTP_DOMAIN } from './bridge/registry.js';
import type { Governance } from './genlayer.js';
import { assertLimits, assertPaymentAuthority } from './payments.js';
import type { Settlement } from './stellar-port.js';
import { prune, type AtomicStore, type State } from './store.js';

// Fenced leases and persist-before-broadcast recovery adapted from AgentPay (MIT).
const WORKER_LEASE_MS = 120_000;
const POLL_MS = 8000;
const MAX_RETRY_MS = 120_000;
const registrationSchema = z.object({ treasury_id: z.string(), agent_id: z.string(), policy_version: z.number().int(), mandate_hash: hash32, text: z.string() });
const decisionSchema = z.object({ request_id: hash32, policy_key: z.string(), request_hash: hash32,
  mandate_hash: hash32, policy_version: z.number().int(), status: verdictSchema, reason: z.string() });

const due = (payment: Payment, now: number) => (payment.retryAt ?? 0) <= now;

export interface BridgeSpendRuntime {
  iris: CctpIrisClient;
  relayer: CctpRelayer;
}

function selectPayment(state: State, now: number): Payment | undefined {
  const executing = state.payments.find(p => p.settlement);
  const bridging = state.payments.find(p => p.status === 'bridging' && due(p, now));
  const governing = state.payments.find(p => p.registration || p.evaluation);
  if (executing && due(executing, now)) return executing;
  if (bridging) return bridging;
  if (governing && due(governing, now)) return governing;
  if (!executing) {
    const approved = state.payments.find(p => p.status === 'approved' && due(p, now));
    if (approved) return approved;
  }
  const merchant = state.payments.find(p => p.status === 'awaiting_settlement' && due(p, now));
  if (merchant) return merchant;
  if (!governing) return state.payments.find(p => (p.status === 'queued' || p.status === 'evaluating') && due(p, now));
  return undefined;
}

function terminal(status: Payment['status'], reason: string): Partial<Payment> {
  return { status, reason, exactRequest: undefined, retryAt: undefined, failures: undefined, x402RecoveryCursor: undefined };
}

function expirePayments(state: State, now: number, canRecoverMerchant: boolean) {
  const current = prune(state, now);
  return {
    ...current,
    payments: current.payments.map(p => pending(p.status) && p.status !== 'executing' && p.status !== 'bridging' &&
      !(p.status === 'awaiting_settlement' && canRecoverMerchant) &&
      Math.min(p.expiresAt, p.x402Authorization ? p.x402Authorization.validUntil * 1000 : p.expiresAt) <= now
      ? { ...p, ...terminal('expired', 'Payment authorization expired.'), retryAt: p.retryAt } : p),
  };
}

function parsedRecord<T>(schema: z.ZodType<T>, raw: string): T | undefined {
  if (!raw) return undefined;
  try { return schema.parse(JSON.parse(raw)); }
  catch { throw new AppError('INVALID_GOVERNANCE_RECORD', 'GenLayer returned an invalid record.'); }
}

export class PaymentWorker {
  constructor(
    private readonly store: AtomicStore,
    private readonly stellar: Settlement,
    private readonly governance: Governance,
    private readonly now = Date.now,
    private readonly report: (reference: string, code: string) => void = () => {},
    private readonly bridge?: BridgeSpendRuntime,
  ) {}

  async runOnce(): Promise<boolean> {
    const token = secret();
    const claimed = await this.store.update(state => {
      const now = this.now();
      if (state.workerLease && state.workerLease.expiresAt > now) return state;
      const next = expirePayments(state, now, !!this.stellar.recoverX402);
      return { ...next, workerLease: { token, expiresAt: now + WORKER_LEASE_MS } };
    });
    if (claimed.workerLease?.token !== token) return false;
    try {
      const payment = selectPayment(claimed, this.now());
      if (!payment) return false;
      try { await this.advance(payment, token); }
      catch (error) { await this.retry(payment.id, token, error); }
      return true;
    } finally {
      await this.store.update(state => state.workerLease?.token === token ? { ...state, workerLease: undefined } : state);
    }
  }

  private async advance(payment: Payment, token: string) {
    if (payment.status === 'bridging') return this.reconcileBridge(payment, token);
    if (payment.settlement) return this.reconcilePayment(payment, token);
    if (payment.registration) return this.reconcileGovernance(payment, token, 'registration', payment.registration);
    if (payment.evaluation) return this.reconcileGovernance(payment, token, 'evaluation', payment.evaluation);
    if (payment.status === 'awaiting_settlement') return this.reconcileMerchant(payment, token);
    const vault = await this.authority(payment);
    if (payment.status === 'approved') return this.execute(payment, token);
    return this.evaluate(payment, vault, token);
  }

  private async authority(payment: Payment): Promise<Vault> {
    const vault = this.vaultFor(payment, (await this.store.read()).vaults);
    const snapshot = await this.stellar.snapshot(vault.id);
    assertPaymentAuthority(vault, snapshot, this.stellar.executor, this.now());
    const destination = payment.destinationDomain !== undefined && payment.mintRecipient
      ? { domain: payment.destinationDomain, bytes32: payment.mintRecipient } : undefined;
    assertLimits(vault.id, snapshot, payment.recipient, payment.amountUnits, [], destination);
    return vault;
  }

  private vaultFor(payment: Payment, vaults: Vault[]) {
    const vault = vaults.find(v => v.id === payment.vaultId);
    if (!vault || vault.policyVersion !== payment.policyVersion || vault.policy.mandateHash !== payment.mandateHash)
      throw new AppError('POLICY_CHANGED', 'The mandate changed before execution.');
    if (payment.expiresAt <= this.now()) throw new AppError('REQUEST_EXPIRED', 'Payment authorization expired.');
    if (vault.status === 'paused' || vault.status === 'revoked')
      throw new AppError('VAULT_INACTIVE', 'The Stellar vault is paused or revoked.');
    return vault;
  }

  private async evaluate(payment: Payment, vault: Vault, token: string) {
    const registered = await this.registrationMatches(payment, vault);
    if (!registered) {
      await this.governance.submit('register_policy', [vault.id, vault.id, vault.policyVersion, vault.policy.mandateHash, vault.policy.mandate],
        journal => this.journalGovernance(payment.id, token, journal, 'registration'));
      return;
    }
    if (!payment.exactRequest) throw new AppError('REQUEST_CONTEXT_MISSING', 'The original payment context is unavailable.');
    await this.governance.submit('evaluate', [payment.id, policyKey(payment), payment.requestHash, payment.exactRequest],
      journal => this.journalGovernance(payment.id, token, journal, 'evaluation'));
  }

  private async registrationMatches(payment: Payment, vault: Vault) {
    const record = parsedRecord(registrationSchema, await this.governance.read('get_policy', policyKey(payment)));
    if (!record) return false;
    if (record.treasury_id !== vault.id || record.agent_id !== vault.id || record.policy_version !== payment.policyVersion ||
        record.mandate_hash !== payment.mandateHash || record.text !== vault.policy.mandate)
      throw new AppError('GOVERNANCE_POLICY_MISMATCH', 'The registered GenLayer mandate does not match the vault policy.');
    return true;
  }

  private async journalGovernance(id: string, token: string, journal: GovernanceJournal, stage: 'registration' | 'evaluation') {
    await this.patch(id, token, (current, state) => {
      this.vaultFor(current, state.vaults);
      if (state.payments.some(p => p.registration || p.evaluation)) throw new AppError('LEASE_LOST', 'The governance journal is busy.', 409);
      return { ...current, [stage]: journal, status: stage === 'registration' ? 'evaluating' : 'awaiting_finality',
        genlayerHash: stage === 'evaluation' ? journal.reference : undefined, retryAt: undefined, failures: undefined };
    });
  }

  private async reconcileGovernance(payment: Payment, token: string, stage: 'registration' | 'evaluation', journal: GovernanceJournal) {
    const status = await this.governance.inspect(journal.reference);
    if (status === 'missing') await this.governance.rebroadcast(journal);
    if (status === 'missing' || status === 'pending') return this.wait(payment.id, token);
    if (status === 'failed') {
      await this.patch(payment.id, token, current => ({ ...current,
        ...terminal(current.status === 'expired' ? 'expired' : 'failed', 'The GenLayer transaction failed.'), [stage]: undefined,
      }));
      return;
    }
    if (stage === 'registration') {
      await this.patch(payment.id, token, current => ({ ...current, registration: undefined, retryAt: undefined, failures: undefined }));
      return;
    }
    let decision: z.infer<typeof decisionSchema> | undefined;
    try { decision = parsedRecord(decisionSchema, await this.governance.read('get_decision', payment.id)); }
    catch (error) {
      if (!(error instanceof AppError)) throw error;
      return this.rejectUnboundDecision(payment.id, token);
    }
    if (!decision) return this.wait(payment.id, token);
    if (decision.request_id !== payment.id || decision.policy_key !== policyKey(payment) ||
        decision.request_hash !== payment.requestHash || decision.mandate_hash !== payment.mandateHash || decision.policy_version !== payment.policyVersion)
      return this.rejectUnboundDecision(payment.id, token);

    const { status: verdict, reason } = decision;
    await this.patch(payment.id, token, current => {
      const expired = current.status === 'expired' || current.expiresAt <= this.now();
      const status = expired ? 'expired' : verdict;
      const explanation = expired ? 'Payment authorization expired.' : reason.trim().slice(0, 600);
      return { ...current, ...terminal(status, explanation), decision: verdict, evaluation: undefined };
    });
  }

  private async rejectUnboundDecision(id: string, token: string) {
    await this.patch(id, token, current => ({ ...current,
      ...terminal(current.status === 'expired' ? 'expired' : 'failed', 'The GenLayer decision does not bind this request and mandate.'), evaluation: undefined,
    }));
  }

  private async execute(payment: Payment, token: string) {
    if (payment.checkout) {
      if (!this.stellar.prepareX402) throw new AppError('X402_UNAVAILABLE', 'Merchant authorization is unavailable.', 503);
      const x402Authorization = await this.stellar.prepareX402(payment);
      await this.patch(payment.id, token, (current, state) => {
        this.vaultFor(current, state.vaults);
        if (current.status !== 'approved') throw new AppError('LEASE_LOST', 'This payment is no longer ready for authorization.', 409);
        return { ...current, status: 'awaiting_settlement', x402Authorization, retryAt: this.now() + 2 * POLL_MS, failures: undefined };
      });
      return;
    }
    const journal = await this.stellar.preparePayment(payment);
    await this.patch(payment.id, token, (current, state) => {
      this.vaultFor(current, state.vaults);
      if (current.status !== 'approved' || state.payments.some(p => p.settlement))
        throw new AppError('LEASE_LOST', 'The payout journal is busy.', 409);
      return { ...current, status: 'executing', settlement: journal, transactionHash: journal.hash, retryAt: undefined, failures: undefined };
    });
    await this.stellar.send(journal);
    await this.wait(payment.id, token);
  }

  private async reconcileMerchant(payment: Payment, token: string) {
    const recovered = await this.stellar.recoverX402?.(payment);
    await this.patch(payment.id, token, current => {
      if (current.status !== 'awaiting_settlement') return current;
      if (typeof recovered === 'string') return { ...current, ...terminal('settled', current.reason ?? ''), transactionHash: recovered };
      if (recovered) return { ...current, x402RecoveryCursor: recovered, retryAt: this.now() + POLL_MS, failures: undefined };
      const validUntil = (current.x402Authorization?.validUntil ?? 0) * 1000;
      if (this.now() >= validUntil + 2 * POLL_MS)
        return { ...current, ...terminal('expired', 'No confirmed Stellar payment was found before the authorization expired.') };
      return { ...current, retryAt: this.now() + 4 * POLL_MS, failures: undefined };
    });
  }

  private async reconcilePayment(payment: Payment, token: string) {
    const journal = payment.settlement!;
    const outcome = await this.stellar.inspectPayment(payment, journal);
    if (outcome === 'missing') {
      await this.stellar.send(journal);
      return this.wait(payment.id, token);
    }
    if (outcome === 'settled' && this.isCrossChain(payment)) {
      const bridge = this.initializeBridge(payment);
      await this.patch(payment.id, token, current => ({ ...current, status: 'bridging', settlement: undefined,
        bridge, retryAt: undefined, failures: undefined }));
      return;
    }
    const message = outcome === 'settled' ? payment.reason ?? '' : outcome === 'failed'
      ? 'The Stellar transaction did not settle the payment.' : 'The Stellar receipt does not prove this payment.';
    await this.patch(payment.id, token, current => ({ ...current, ...terminal(outcome, message), settlement: undefined }));
  }

  private isCrossChain(payment: Payment) {
    return payment.destinationDomain !== undefined && payment.destinationDomain !== STELLAR_CCTP_DOMAIN;
  }

  private initializeBridge(payment: Payment): PaymentBridgeState {
    if (!payment.destinationDomain || !payment.mintRecipient || !payment.maxFeeUnits)
      throw new AppError('CCTP_INVALID_ROUTE', 'The cross-chain destination details are incomplete.', 409);
    const amount6 = String(BigInt(payment.amountUnits) / 10n);
    const maxFee6 = String(BigInt(payment.maxFeeUnits) / 10n);
    const { intent } = prepareWithdrawal({ sourceAddress: payment.vaultId,
      destinationDomain: payment.destinationDomain, recipient: payment.recipient,
      amountUnits: amount6, maxFeeUnits: maxFee6 });
    return {
      transferId: payment.id, sourceDomain: STELLAR_CCTP_DOMAIN, destinationDomain: payment.destinationDomain,
      destinationChain: payment.destinationChain ?? intent.destinationDomain.toString(),
      destinationLabel: payment.destinationLabel ?? payment.destinationChain ?? 'CCTP destination',
      destinationFamily: payment.destinationFamily ?? 'evm', destinationAddress: payment.recipient,
      amountUnits: amount6, maxFeeUnits: maxFee6, intent, status: 'awaiting_attestation',
      ...(payment.transactionHash ? { sourceTransactionHash: payment.transactionHash } : {}),
    };
  }

  private async reconcileBridge(payment: Payment, token: string) {
    if (!this.bridge) throw new AppError('CCTP_RELAYER_UNAVAILABLE', 'The CCTP relayer runtime is not configured.', 503);
    const state = payment.bridge;
    if (!state) throw new AppError('CCTP_INVALID_ROUTE', 'The cross-chain transfer state is missing.', 409);
    if (state.status === 'awaiting_attestation') {
      if (!state.sourceTransactionHash) throw new AppError('CCTP_INVALID_TRANSACTION_HASH', 'The source burn transaction is missing.', 409);
      const result = await resolveSourceBurn(this.bridge.iris, state.intent, state.sourceTransactionHash);
      if (result.status === 'pending') return this.patchBridge(payment.id, token, { retryAt: this.now() + POLL_MS });
      return this.patchBridge(payment.id, token, { status: 'minting', attestation: result.attestation,
        netAmountUnits: result.attestation.netAmountUnits, retryAt: undefined, error: undefined });
    }
    if (state.status !== 'minting' || !state.attestation)
      throw new AppError('CCTP_INVALID_ATTESTATION', 'The CCTP attestation is missing.', 409);
    const prepared = prepareDestinationMint(state.attestation);
    if (!state.mintSubmission) {
      const mintSubmission = await this.bridge.relayer.prepareMint?.(prepared);
      if (!mintSubmission)
        throw new AppError('CCTP_RELAY_JOURNAL_UNAVAILABLE', 'The destination relayer cannot save a mint journal.', 503);
      return this.patchBridge(payment.id, token, { mintSubmission,
        ...(mintSubmission.relayTaskId ? {} : { destinationTransactionHash: mintSubmission.transactionHash }),
        retryAt: undefined, error: undefined });
    }
    const outcome = await this.bridge.relayer.reconcileMint(prepared, state.mintSubmission.transactionHash, state.mintSubmission);
    if (outcome.status === 'pending') {
      if (state.mintSubmission.signedTransaction && this.bridge.relayer.broadcastMint) {
        const mintSubmission = await this.bridge.relayer.broadcastMint(prepared, state.mintSubmission);
        return this.patchBridge(payment.id, token, { mintSubmission, retryAt: this.now() + POLL_MS });
      }
      return this.patchBridge(payment.id, token, { retryAt: this.now() + POLL_MS });
    }
    if (outcome.status === 'failed')
      return this.patchBridge(payment.id, token, { mintSubmission: undefined, retryAt: this.now() + POLL_MS });
    if (outcome.status === 'confirmed') {
      await this.patch(payment.id, token, current => ({ ...current, ...terminal('settled', current.reason ?? ''),
        bridge: current.bridge ? { ...current.bridge, status: 'complete',
          destinationTransactionHash: outcome.transactionHash, mintSubmission: undefined, retryAt: undefined, error: undefined } : current.bridge,
        transactionHash: current.transactionHash ?? outcome.transactionHash }));
      return;
    }
    await this.patch(payment.id, token, current => ({ ...current, ...terminal('verification_failed',
      'The destination mint receipt does not prove this payment.'),
      bridge: current.bridge ? { ...current.bridge, status: 'verification_failed',
        destinationTransactionHash: outcome.transactionHash, mintSubmission: undefined, retryAt: undefined, error: 'CCTP_MINT_REJECTED' } : current.bridge }));
  }

  private async patchBridge(id: string, token: string, change: Partial<PaymentBridgeState>) {
    await this.patch(id, token, current => current.bridge
      ? { ...current, bridge: { ...current.bridge, ...change }, retryAt: change.retryAt }
      : current);
  }

  private async wait(id: string, token: string) {
    await this.patch(id, token, current => ({ ...current, failures: undefined, retryAt: this.now() + POLL_MS }));
  }

  private async retry(id: string, token: string, error: unknown) {
    if (error instanceof AppError && error.code === 'LEASE_LOST') return;
    const failure = error instanceof AppError || error instanceof CctpError ? error : undefined;
    const code = failure?.code ?? 'UPSTREAM_UNAVAILABLE';
    const status = failure?.status ?? 500;
    this.report(id, code);
    await this.patch(id, token, current => {
      if (current.status === 'bridging' && current.bridge) {
        if (status < 500)
          return { ...current, ...terminal('failed', error instanceof Error ? error.message : 'The CCTP transfer failed.'),
            bridge: { ...current.bridge, status: 'failed', error: code, retryAt: undefined } };
        const failures = (current.failures ?? 0) + 1;
        const retryAt = this.now() + Math.min(MAX_RETRY_MS, POLL_MS * 2 ** Math.min(8, failures - 1));
        return { ...current, failures, retryAt,
          bridge: { ...current.bridge, failures, retryAt, error: code } };
      }
      const journaled = !!(current.evaluation || current.registration || current.settlement);
      if (!journaled && failure && status < 500)
        return { ...current, ...terminal(code === 'REQUEST_EXPIRED' || code === 'POLICY_EXPIRED' ? 'expired' : 'failed',
          error instanceof Error ? error.message : 'The payment request failed.') };
      const failures = (current.failures ?? 0) + 1;
      const retryAt = this.now() + Math.min(MAX_RETRY_MS, POLL_MS * 2 ** Math.min(8, failures - 1));
      return { ...current, failures, retryAt };
    }, false);
  }

  private async patch(id: string, token: string, change: (payment: Payment, state: State) => Payment, strict = true) {
    await this.store.update(state => {
      if (state.workerLease?.token !== token || state.workerLease.expiresAt <= this.now()) {
        if (strict) throw new AppError('LEASE_LOST', 'The worker lease expired.', 409);
        return state;
      }
      return { ...state, payments: state.payments.map(p => p.id === id ? change(p, state) : p) };
    });
  }
}
