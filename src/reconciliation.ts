import { BridgeTransfers } from './bridge-service.js';
import { createCctpRelayer, createIrisClient } from './bridge/index.js';
import type { readConfig } from './config.js';
import { displayAmount, unresolved } from './domain.js';
import type { Governance } from './genlayer.js';
import { OwnerOperations } from './owner.js';
import { Passkeys } from './passkeys.js';
import type { createStellar } from './stellar.js';
import type { AtomicStore } from './store.js';
import { TelegramBot, telegramSender } from './telegram.js';
import { PaymentWorker } from './worker.js';
import { createX402Merchant } from './x402-merchant.js';

export function createReconciliation(store: AtomicStore, stellar: ReturnType<typeof createStellar>, governance: Governance,
  config: ReturnType<typeof readConfig>, report: (reference: string, code: string) => void = () => {}) {
  const owners = new OwnerOperations(store, stellar, Date.now, report);
  const worker = new PaymentWorker(store, stellar, governance, Date.now, report);
  const passkeys = stellar.passkeyChain ? new Passkeys(store, config.appOrigin, stellar.passkeyChain, Date.now, report) : undefined;
  const bridge = passkeys ? new BridgeTransfers(store, { owners, iris: createIrisClient(), ready: config.cctp.directions,
    relayer: createCctpRelayer(config.cctp.relayer), report }) : undefined;
  const telegram = config.telegram ? new TelegramBot(store, {
    ...config.telegram, appOrigin: config.appOrigin, report,
    send: config.telegram.token ? telegramSender(config.telegram.token) : undefined,
    async vaultSummary(owner) {
      const vaults = (await store.read()).vaults.filter(vault => vault.owner === owner).slice(0, 5);
      if (!vaults.length) return 'Open the workspace to create your first vault.';
      const summaries = await Promise.allSettled(vaults.map(vault => stellar.snapshot(vault.id)));
      return vaults.map((vault, index) => {
        const result = summaries[index];
        return result?.status === 'fulfilled' && result.value.owner === owner
          ? `${vault.name} · ${displayAmount(result.value.balance)} USDC` : `${vault.name} · balance unavailable`;
      }).join('\n');
    },
    async activity(owner) {
      const state = await store.read();
      const vaults = new Set(state.vaults.filter(vault => vault.owner === owner).map(vault => vault.id));
      const payments = state.payments.filter(payment => vaults.has(payment.vaultId)).map(payment => ({
        createdAt: payment.createdAt, summary: `Agent payment · ${displayAmount(payment.amountUnits)} USDC · ${payment.status.replaceAll('_', ' ')}`,
      }));
      const transfers = (state.bridgeTransfers ?? []).filter(transfer => vaults.has(transfer.vaultId)).map(transfer => ({
        createdAt: transfer.createdAt, summary: `${transfer.direction === 'deposit' ? 'Deposit' : 'Withdrawal'} · ${transfer.amount} USDC · ${transfer.status.replaceAll('_', ' ')}`,
      }));
      return [...payments, ...transfers].sort((a, b) => b.createdAt - a.createdAt).slice(0, 5)
        .map(item => item.summary).join('\n') || 'Your vault has no recent activity.';
    },
    async policySummary(owner) {
      const vaults = (await store.read()).vaults.filter(vault => vault.owner === owner).slice(0, 5);
      if (!vaults.length) return 'Open the workspace to create your first vault.';
      return vaults.map(vault => [
        `${vault.name} · policy v${vault.policyVersion}`,
        `${displayAmount(vault.policy.perPaymentUnits)} USDC per payment`,
        `weekly ${displayAmount(vault.policy.weeklyUnits)} · lifetime ${displayAmount(vault.policy.lifetimeUnits)}`,
        `${vault.policy.recipients.length} allowed recipient${vault.policy.recipients.length === 1 ? '' : 's'}`,
        `expires ${new Date(vault.policy.validUntil * 1000).toISOString().slice(0, 10)}`,
      ].join('\n')).join('\n\n');
    },
    async statsSummary(owner) {
      const state = await store.read();
      const vaults = new Set(state.vaults.filter(vault => vault.owner === owner).map(vault => vault.id));
      const payments = state.payments.filter(payment => vaults.has(payment.vaultId));
      const settled = payments.filter(payment => payment.status === 'settled');
      const volume = settled.reduce((total, payment) => total + BigInt(payment.amountUnits), 0n);
      const rejected = payments.filter(payment => payment.status === 'rejected').length;
      const failed = payments.filter(payment => payment.status === 'failed' || payment.status === 'verification_failed').length;
      const pending = payments.filter(payment => !['settled', 'rejected', 'failed', 'verification_failed', 'expired'].includes(payment.status)).length;
      return [
        `Requests: ${payments.length}`,
        `Settled: ${settled.length} · ${displayAmount(String(volume))} USDC`,
        `Pending: ${pending} · rejected: ${rejected} · failed: ${failed}`,
      ].join('\n');
    },
  }) : undefined;
  return {
    owners, passkeys, bridge, telegram,
    merchant: config.merchant ? createX402Merchant({ ...config.merchant, appOrigin: config.appOrigin,
      recoverReceipt: stellar.lookupX402Receipt }) : undefined,
    async reconcile() {
      const tasks = Object.entries({ payments: worker.runOnce(), owner: owners.runPending(),
        passkeys: passkeys?.runPending(), bridge: bridge?.runPending(), telegram: telegram?.runPending() });
      const results = await Promise.allSettled(tasks.map(([, result]) => result));
      const failed = results.flatMap((result, index) => result.status === 'rejected' ? [tasks[index]![0]] : []);
      for (const task of failed) report(task, 'RECONCILIATION_FAILED');
      const state = await store.read();
      return failed.length > 0 || state.payments.some(unresolved) || state.operations.some(operation => operation.status === 'pending') ||
        !!(passkeys && state.passkeys?.some(passkey => !passkey.ready && !passkey.verificationFailed)) ||
        !!bridge?.needsWork(state) || !!telegram?.needsWork(state);
    },
  };
}
