import { randomBytes } from 'node:crypto';
import {
  createDelegation, getSmartAccountsEnvironment, Implementation, ScopeType, toMetaMaskSmartAccount,
} from '@metamask/smart-accounts-kit';
import {
  concat, createPublicClient, defineChain, encodeFunctionData, erc20Abi, getAddress, http, parseAbi,
  keccak256, toHex, type Address, type Hex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { bytesToHex } from 'viem/utils';
import { evmMint } from './calls.js';
import type { CctpMintHandler } from './mint.js';
import { verifiesEvmMint } from './receipts.js';
import { CctpError, type CctpMintSubmission, type CctpPreparedMint, type EvmCctpRoute } from './types.js';
import { normalizeTransactionHash } from './wire.js';

export const ONESHOT_DEFAULT_URL = 'https://relayer.1shotapi.dev/relayers';
const ONESHOT_TESTNET_CHAIN_IDS = new Set([84532, 11155111, 5042002]);
const MOCK_FEE_UNITS = 100_000n;
const actionAbi = parseAbi([
  'function transfer(address to, uint256 amount) returns (bool)',
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
]);

export interface OneShotSettings {
  url: string;
  delegationSecret?: string;
}

interface Capabilities {
  feeCollector: Address;
  targetAddress: Address;
  tokens: Array<{ address: Address; symbol: string; decimals: string | number }>;
}

interface EstimateResult {
  success: boolean;
  requiredPaymentAmount?: string;
  context?: string;
  error?: string;
}

interface StatusResult {
  status: number;
  hash?: string;
  message?: string;
  receipt?: { transactionHash: string; blockNumber?: string | null; gasUsed?: string };
}

interface RpcErrorShape { code?: number; message?: string; data?: unknown }

function toRelayerJson(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'bigint') return `0x${value.toString(16)}`;
  if (value instanceof Uint8Array) return bytesToHex(value);
  if (Array.isArray(value)) return value.map(toRelayerJson);
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) out[key] = toRelayerJson(entry);
    return out;
  }
  return value;
}

function rpcUrlFor(settings: OneShotSettings): string {
  try {
    const url = new URL(settings.url);
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      throw new Error('invalid protocol');
    return url.href;
  } catch {
    throw new CctpError('CCTP_1SHOT_CONFIG', 'SPP_CCTP_1SHOT_URL must be an HTTPS endpoint.', 503);
  }
}

async function relayerRpc<T>(url: string, method: string, params: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(url, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new CctpError('CCTP_1SHOT_UNAVAILABLE', 'The 1Shot relayer is unavailable. Retry shortly.', 503);
  }
  const payload = await response.json().catch(() => undefined) as
    { result?: T; error?: RpcErrorShape } | undefined;
  if (!response.ok || !payload || payload.error || payload.result === undefined) {
    const error = payload?.error;
    const code = error?.code ?? response.status;
    const detail = error?.message ?? `HTTP ${response.status}`;
    if (code === 4203) throw new CctpError('CCTP_1SHOT_RATE_LIMITED', 'The 1Shot relayer rate limit was hit. Retry shortly.', 429);
    if (code === 4200 || code === 4205) throw new CctpError('CCTP_1SHOT_INSUFFICIENT_FEE', 'The destination relayer wallet needs more USDC to pay the 1Shot fee.', 503);
    if (code === 4204) throw new CctpError('CCTP_1SHOT_QUOTE_EXPIRED', 'The 1Shot fee quote expired.', 409);
    if (code === 4214) throw new CctpError('CCTP_1SHOT_DUPLICATE_TASK', 'This 1Shot task was already submitted.', 409);
    if (code === 4208) throw new CctpError('CCTP_1SHOT_UNKNOWN_TASK', 'The 1Shot task is not known yet.', 404);
    throw new CctpError('CCTP_1SHOT_RPC', `The 1Shot relayer rejected ${method} (${String(code)}): ${detail}`, 503);
  }
  return payload.result;
}

function chainFor(route: EvmCctpRoute, rpcUrl: string) {
  return defineChain({
    id: route.chainId, name: route.label, testnet: true,
    nativeCurrency: route.domain === 26 ? { name: 'USDC', symbol: 'USDC', decimals: 18 } : { name: 'Native currency', symbol: 'GAS', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
}

export function supportsOneShot(route: EvmCctpRoute): boolean {
  return ONESHOT_TESTNET_CHAIN_IDS.has(route.chainId);
}

export function createOneShotEvmRelay(route: EvmCctpRoute, rpcUrl: string, privateKey: Hex, settings: OneShotSettings): CctpMintHandler {
  const relayerUrl = rpcUrlFor(settings);
  const account = privateKeyToAccount(privateKey);
  const chain = chainFor(route, rpcUrl);
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 15_000 }) });
  const estimateMethod = 'relayer_estimate7710Transaction';
  const sendMethod = 'relayer_send7710Transaction';
  const capabilitiesCache = new Map<number, Promise<Capabilities>>();

  async function capabilities(): Promise<Capabilities> {
    let cached = capabilitiesCache.get(route.chainId);
    if (!cached) {
      cached = relayerRpc<Record<string, Capabilities>>(relayerUrl, 'relayer_getCapabilities', [String(route.chainId)])
        .then(result => {
          const cap = result[String(route.chainId)];
          if (!cap) throw new CctpError('CCTP_1SHOT_UNSUPPORTED', `The 1Shot relayer does not support ${route.label}.`, 503);
          return cap;
        });
      capabilitiesCache.set(route.chainId, cached);
    }
    return cached; 
  }

  async function check(prepared: CctpPreparedMint) {
    if (prepared.family !== 'evm' || prepared.domain !== route.domain || prepared.chainId !== route.chainId ||
        prepared.token.toLowerCase() !== route.usdc.toLowerCase() ||
        prepared.tokenMessenger.toLowerCase() !== route.tokenMessenger.toLowerCase() ||
        prepared.messageTransmitter.toLowerCase() !== route.messageTransmitter.toLowerCase() ||
        await publicClient.getChainId() !== route.chainId)
      throw new CctpError('CCTP_WRONG_NETWORK', 'The 1Shot relayer must use the configured EVM Testnet network.', 503);
    return prepared;
  }

  async function simulate(call: { to: Address; data: Hex }) {
    const outcome = await publicClient.call({ account, to: call.to, data: call.data, value: 0n }).catch(() => undefined);
    if (!outcome || outcome.data !== `0x${'0'.repeat(63)}1`)
      throw new CctpError('CCTP_MINT_REJECTED', 'The CCTP contract did not accept the mint simulation.', 409);
  }

  async function authorizationList(): Promise<unknown[] | undefined> {
    const environment = getSmartAccountsEnvironment(route.chainId);
    const implementation = environment.implementations.EIP7702StatelessDeleGatorImpl;
    if (!implementation)
      throw new CctpError('CCTP_1SHOT_UNSUPPORTED', `No EIP-7702 delegator implementation is registered for ${route.label}.`, 503);
    const code = await publicClient.getCode({ address: account.address });
    if (code && code.toLowerCase().includes(implementation.slice(2).toLowerCase())) return undefined;
    if (!code || code === '0x') {
      const nonce = await publicClient.getTransactionCount({ address: account.address, blockTag: 'pending' });
      const authorization = await account.signAuthorization({
        chainId: route.chainId, contractAddress: getAddress(implementation), nonce,
      });
      return [{ address: authorization.address, chainId: authorization.chainId, nonce: authorization.nonce,
        r: authorization.r, s: authorization.s, yParity: authorization.yParity ?? 0 }];
    }
    throw new CctpError('CCTP_1SHOT_UPGRADE_REQUIRED', 'The destination relayer account has incompatible code for EIP-7702 execution.', 503);
  }

  async function smartAccount() {
    return toMetaMaskSmartAccount({
      client: publicClient, implementation: Implementation.Stateless7702,
      address: account.address, signer: { account },
    });
  }

  async function buildBundle(feeAmount: bigint, prepared: Extract<CctpPreparedMint, { family: 'evm' }>, cap: Capabilities, auth: unknown[] | undefined) {
    const token = cap.tokens.find(entry => entry.symbol.toUpperCase() === 'USDC') ??
      cap.tokens.find(entry => entry.address.toLowerCase() === route.usdc.toLowerCase());
    if (!token) throw new CctpError('CCTP_1SHOT_TOKEN', `The 1Shot relayer does not accept USDC on ${route.label}.`, 503);
    const usdc = getAddress(token.address);
    const smart = await smartAccount();
    const delegation = createDelegation({
      to: getAddress(cap.targetAddress),
      from: smart.address,
      environment: smart.environment,
      salt: bytesToHex(Uint8Array.from(randomBytes(32))),
      scope: {
        type: ScopeType.FunctionCall,
        targets: [usdc, route.messageTransmitter],
        selectors: [actionAbi[0], actionAbi[1]],
      },
    });
    const signed = { ...delegation, signature: await smart.signDelegation({ delegation }) };
    const feeExecution = {
      target: usdc, value: '0',
      data: encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [getAddress(cap.feeCollector), feeAmount] }),
    };
    const work = evmMint(route.messageTransmitter, prepared);
    const workExecution = { target: work.to, value: work.value, data: work.data };
    return {
      chainId: String(route.chainId),
      ...(auth ? { authorizationList: auth } : {}),
      transactions: [{ permissionContext: [toRelayerJson(signed)], executions: [feeExecution, workExecution] }],
    };
  }

  async function prepareMint(input: CctpPreparedMint): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    if (prepared.family !== 'evm') throw new CctpError('CCTP_WRONG_NETWORK', 'Expected an EVM CCTP mint.', 503);
    await simulate(evmMint(route.messageTransmitter, prepared));
    const blockNumber = await publicClient.getBlockNumber({ cacheTime: 0 });
    const hash = keccak256(concat([toHex(route.chainId, { size: 32 }), prepared.message, prepared.attestation]));
    return {
      transactionHash: hash,
      signedTransaction: '1shot',
      preparedLedger: blockNumber <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(blockNumber) : undefined,
      relayTaskId: hash,
    };
  }

  async function broadcastMint(input: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    if (prepared.family !== 'evm' || submission.signedTransaction !== '1shot' ||
        normalizeTransactionHash('evm', submission.transactionHash) !== submission.relayTaskId)
      throw new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved 1Shot mint journal is invalid.', 409);
    const cap = await capabilities();
    const auth = await authorizationList();
    let params = await buildBundle(MOCK_FEE_UNITS, prepared, cap, auth);
    let estimate = await relayerRpc<EstimateResult>(relayerUrl, estimateMethod, params);
    if (!estimate.success) throw new CctpError('CCTP_1SHOT_ESTIMATE_FAILED', estimate.error ?? 'The 1Shot relayer could not estimate the mint bundle.', 503);
    const required = BigInt(estimate.requiredPaymentAmount ?? MOCK_FEE_UNITS);
    if (required !== MOCK_FEE_UNITS) {
      params = await buildBundle(required, prepared, cap, auth);
      estimate = await relayerRpc<EstimateResult>(relayerUrl, estimateMethod, params);
      if (!estimate.success) throw new CctpError('CCTP_1SHOT_ESTIMATE_FAILED', estimate.error ?? 'The 1Shot relayer could not estimate the mint bundle.', 503);
    }
    try {
      await relayerRpc<string>(relayerUrl, sendMethod, {
        ...params,
        taskId: submission.relayTaskId,
        context: estimate.context,
        ...(settings.delegationSecret ? { delegationSecret: settings.delegationSecret } : {}),
        memo: `spp-cctp-mint:${prepared.nonce.slice(0, 42)}`,
      });
    } catch (error) {
      if (!(error instanceof CctpError) || error.code !== 'CCTP_1SHOT_DUPLICATE_TASK') throw error;
    }
    return { ...submission, broadcastStatus: 'submitted' };
  }

  async function submitMint(input: CctpPreparedMint): Promise<CctpMintSubmission> {
    const prepared = await check(input);
    return broadcastMint(prepared, await prepareMint(prepared));
  }

  async function reconcileMint(input: CctpPreparedMint, transactionHash: string, submission?: CctpMintSubmission) {
    const prepared = await check(input);
    if (prepared.family !== 'evm') throw new CctpError('CCTP_WRONG_NETWORK', 'Expected an EVM CCTP mint.', 503);
    const relayTaskId = submission?.relayTaskId ?? normalizeTransactionHash('evm', transactionHash);
    if (submission && submission.broadcastStatus !== 'submitted') return { status: 'pending' as const, transactionHash: relayTaskId };
    let status: StatusResult;
    try {
      status = await relayerRpc<StatusResult>(relayerUrl, 'relayer_getStatus', { id: relayTaskId, logs: false });
    } catch (error) {
      if (error instanceof CctpError && error.code === 'CCTP_1SHOT_UNKNOWN_TASK')
        return { status: 'pending' as const, transactionHash: relayTaskId };
      throw error;
    }
    if (status.status === 400 || status.status === 500)
      return { status: 'failed' as const, transactionHash: relayTaskId };
    if (status.status !== 200 || !status.receipt?.transactionHash)
      return { status: 'pending' as const, transactionHash: relayTaskId };
    const hash = normalizeTransactionHash('evm', status.receipt.transactionHash) as Hex;
    let receipt;
    try { receipt = await publicClient.getTransactionReceipt({ hash }); }
    catch { return { status: 'pending' as const, transactionHash: relayTaskId }; }
    const ledger = receipt.blockNumber <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(receipt.blockNumber) : undefined;
    if (receipt.status === 'reverted') return { status: 'failed' as const, transactionHash: hash, ledger };
    const confirmed = receipt.status === 'success' && verifiesEvmMint(prepared, receipt.logs);
    return { status: confirmed ? 'confirmed' as const : 'verification_failed' as const, transactionHash: hash, ledger };
  }

  return { prepareMint, broadcastMint, submitMint, reconcileMint };
}
