import { BridgeTransfers } from './bridge-service.js';
import { createCctpRelayer, createIrisClient } from './bridge/index.js';
import { resolveCctpRoute } from './bridge/registry.js';
import type { readConfig } from './config.js';
import { AppError, displayAmount, unresolved } from './domain.js';
import type { Governance } from './genlayer.js';
import { OwnerOperations } from './owner.js';
import { Passkeys } from './passkeys.js';
import { Payments } from './payments.js';
import type { createStellar } from './stellar.js';
import type { AtomicStore } from './store.js';
import { TelegramBot, telegramSender } from './telegram.js';
import { PaymentWorker } from './worker.js';
import { createX402Merchant } from './x402-merchant.js';

export function createReconciliation(store: AtomicStore, stellar: ReturnType<typeof createStellar>, governance: Governance,
  config: ReturnType<typeof readConfig>, report: (reference: string, code: string) => void = () => {}) {
  const owners = new OwnerOperations(store, stellar, Date.now, report);
  const passkeys = stellar.passkeyChain ? new Passkeys(store, config.appOrigin, stellar.passkeyChain, Date.now, report) : undefined;
  const iris = createIrisClient();
  const relayer = createCctpRelayer(config.cctp.relayer);
  const bridge = new BridgeTransfers(store, { ...(passkeys ? { owners } : {}), iris, ready: config.cctp.directions,
    relayer, report });
  const payments = new Payments(store, stellar, Date.now, { bridge, keySecret: config.apiKeySecret });
  const worker = new PaymentWorker(store, stellar, governance, Date.now, report, { iris, relayer });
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
    async balance(owner) {
      const rows = await payments.ownerBalance(owner);
      if (!rows.length) return 'Open the workspace to create your first vault.';
      return rows.map(row => [
        `${row.name} · ${row.balance} USDC`,
        row.readyToSpend ? 'Ready to spend' : `Blocked: ${row.blockers.map(blocker => blocker.code).join(', ')}`,
      ].join('\n')).join('\n\n');
    },
    async requests(owner) {
      const rows = await payments.listForOwner(owner, 8);
      if (!rows.length) return 'No payment requests yet. Use /request to create one.';
      return rows.map(payment => `${payment.service} · ${displayAmount(payment.amountUnits)} USDC · ${payment.status.replaceAll('_', ' ')}\n${payment.id}`).join('\n\n');
    },
    async request(owner, { args, updateId, chatId }) {
      const parsed = parseTelegramRequest(args);
      const state = await store.read();
      const vault = state.vaults.find(entry => entry.owner === owner);
      if (!vault) throw new AppError('VAULT_NOT_FOUND', 'Create an agent vault in the workspace before requesting a payment.', 404);
      const payment = await payments.createForOwner(owner, vault.id, {
        recipient: parsed.recipient,
        amount: parsed.amount,
        service: parsed.service,
        purpose: parsed.purpose,
        idempotencyKey: `telegram:${chatId}:${updateId}`,
        ...(parsed.chain ? { destination_chain: parsed.chain } : {}),
      }, `telegram:${chatId}`);
      const destination = payment.destinationLabel ?? 'Stellar Testnet';
      return {
        paymentId: payment.id,
        status: payment.status,
        text: [
          `Payment request submitted through ${vault.name}`,
          `ID: ${payment.id}`,
          `${payment.service} · ${payment.amount} USDC`,
          `Destination: ${destination}`,
          `Status: ${payment.status.replaceAll('_', ' ')}`,
          '',
          'I will message this chat again when the verdict or payout changes. Use /status to check immediately.',
        ].join('\n'),
      };
    },
    async paymentStatus(owner, paymentId) {
      const payment = await payments.getForOwner(owner, paymentId);
      const lines = [
        `Request ${payment.id}`,
        `${payment.service} · ${payment.amount} USDC`,
        `Status: ${payment.status.replaceAll('_', ' ')}`,
        `Paid: ${payment.paid ? 'yes' : 'no'}`,
        `Destination: ${payment.destinationLabel ?? 'Stellar Testnet'}`,
        ...(payment.decision ? [`GenLayer verdict: ${payment.decision.replaceAll('_', ' ')}`] : []),
        ...(payment.denialCode ? [`Denial code: ${payment.denialCode}`] : []),
        ...(payment.reason ? [`Reason: ${payment.reason}`] : []),
        ...(payment.transactionHash ? [`Transaction: ${payment.transactionHash}`] : []),
        `Explorer: ${config.appOrigin}/scan?request=${payment.id}`,
      ];
      return { status: payment.status, text: lines.join('\n') };
    },
  }) : undefined;
  return {
    owners, passkeys, bridge, telegram, keySecret: config.apiKeySecret,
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

function parseTelegramRequest(args: string) {
  const trimmed = args.trim();
  if (!trimmed) throw new AppError('INVALID_INPUT', 'Usage: /request <service> <amount> <recipient> [chain] [purpose]', 400);
  let service = '';
  let amount = '';
  let recipient = '';
  let chain: string | undefined;
  let purpose = '';
  if (trimmed.includes('|')) {
    const parts = trimmed.split('|').map(part => part.trim()).filter(Boolean);
    if (parts.length < 3) throw new AppError('INVALID_INPUT', 'Use service | amount | recipient | [chain] | [purpose].', 400);
    [service, amount, recipient] = parts as [string, string, string];
    if (parts.length >= 5) {
      chain = parts[3];
      purpose = parts.slice(4).join(' | ');
    } else if (parts.length === 4) {
      purpose = parts[3]!;
    }
  } else {
    const tokens = trimmed.split(/\s+/);
    if (tokens.length < 3) throw new AppError('INVALID_INPUT', 'Usage: /request <service> <amount> <recipient> [chain] [purpose]', 400);
    [service, amount, recipient] = tokens as [string, string, string];
    const rest = tokens.slice(3);
    const inline = recipient.indexOf(':');
    if (inline > 0 && resolveCctpRoute(recipient.slice(0, inline))) {
      chain = recipient.slice(0, inline);
      recipient = recipient.slice(inline + 1);
    } else if (rest[0] && resolveCctpRoute(rest[0])) {
      chain = rest.shift();
    }
    purpose = rest.join(' ');
  }
  const inline = recipient.indexOf(':');
  if (inline > 0 && resolveCctpRoute(recipient.slice(0, inline))) {
    chain = recipient.slice(0, inline);
    recipient = recipient.slice(inline + 1);
  }
  if (!service || !amount || !recipient)
    throw new AppError('INVALID_INPUT', 'Usage: /request <service> <amount> <recipient> [chain] [purpose]', 400);
  return { service, amount, recipient, chain, purpose: purpose || 'Requested via Telegram' };
}
