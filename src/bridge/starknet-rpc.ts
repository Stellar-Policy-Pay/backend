import type { Hex } from 'viem';
import { cairoU256 } from './calls.js';
import type { StarknetMintReceipt, StarknetMintTransport, StarknetRelaySettings, StarknetSignedInvoke } from './starknet-relay.js';
import { CctpError } from './types.js';

export const STARKNET_SEPOLIA_CHAIN_ID = '0x534e5f5345504f4c4941';
const RPC_TIMEOUT_MS = 12_000;

type FeeBound = { max_amount: bigint; max_price_per_unit: bigint };
type StarknetSdkCall = { contractAddress: string; entrypoint: string; calldata: string[] };
type StarknetEventFilter = { address: string; keys: string[][]; to_block: 'latest'; chunk_size: number };

interface StarknetProvider {
  getChainId(): Promise<string>;
  getNonceForAddress(address: string, block: 'l1_accepted'): Promise<string>;
  invokeSignedTx(transaction: StarknetSignedInvoke): Promise<{ transaction_hash: string }>;
  getTransactionReceipt(hash: string): Promise<StarknetMintReceipt>;
  callContract(call: StarknetSdkCall, block: 'latest'): Promise<string[]>;
  getEvents(filter: StarknetEventFilter): Promise<{ events: readonly { transaction_hash: string }[]; continuation_token?: string }>;
}

interface StarknetSdk {
  RpcProvider: { create(options: { nodeUrl: string; plugins: false; baseFetch: typeof fetch }): Promise<StarknetProvider> };
  Account: new (options: { provider: StarknetProvider; address: string; signer: Hex; cairoVersion: '1'; plugins: false }) => {
    getSignedTransaction(call: StarknetSdkCall, details: { tip: bigint }): Promise<unknown>;
  };
  hash: {
    getSelectorFromName(name: string): string;
    calculateInvokeTransactionHash(input: {
      senderAddress: string; chainId: typeof STARKNET_SEPOLIA_CHAIN_ID; version: '0x3'; nonce: string; compiledCalldata: string[];
      tip: bigint; paymasterData: []; accountDeploymentData: []; nonceDataAvailabilityMode: 0; feeDataAvailabilityMode: 0;
      resourceBounds: { l1_gas: FeeBound; l2_gas: FeeBound; l1_data_gas: FeeBound };
    }): string;
  };
  ec: { starkCurve: { sign(hash: string, privateKey: Hex): { r: bigint; s: bigint } } };
}

function boundedFetch(input: RequestInfo | URL, init?: RequestInit) {
  const timeout = AbortSignal.timeout(RPC_TIMEOUT_MS);
  const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
  return globalThis.fetch(input, { ...init, signal, redirect: 'error' });
}

function feeBound(resource: { max_amount: string; max_price_per_unit: string }): FeeBound {
  return { max_amount: BigInt(resource.max_amount), max_price_per_unit: BigInt(resource.max_price_per_unit) };
}

function rpcUnavailable() {
  return new CctpError('CCTP_STARKNET_RPC_UNAVAILABLE', 'The Starknet Sepolia RPC is unavailable.', 503);
}

export function createStarknetRpcTransport(settings: StarknetRelaySettings): StarknetMintTransport {
  const packageName = 'starknet';
  let sdk: Promise<StarknetSdk> | undefined;
  let provider: Promise<StarknetProvider> | undefined;

  async function loadSdk() {
    sdk ??= import(packageName).catch(() => {
      throw new CctpError('CCTP_STARKNET_SDK_UNAVAILABLE', 'Install the Starknet SDK to use the Sepolia mint relayer.', 503);
    });
    return sdk;
  }

  async function loadProvider() {
    const library = await loadSdk();
    provider ??= library.RpcProvider.create({ nodeUrl: settings.rpcUrl, plugins: false, baseFetch: boundedFetch }).catch(() => {
      provider = undefined;
      throw rpcUnavailable();
    });
    return provider;
  }

  return {
    async getChainId() { return (await loadProvider()).getChainId(); },
    async getFinalizedNonce() { return (await loadProvider()).getNonceForAddress(settings.accountAddress, 'l1_accepted'); },
    async signInvoke(call) {
      const library = await loadSdk();
      const account = new library.Account({ provider: await loadProvider(), address: settings.accountAddress,
        signer: settings.privateKey, cairoVersion: '1', plugins: false });
      return account.getSignedTransaction({ ...call, calldata: [...call.calldata] }, { tip: 0n });
    },
    async verifySignedInvoke(transaction) {
      const library = await loadSdk();
      const { l1_gas, l2_gas, l1_data_gas } = transaction.resource_bounds;
      const digest = library.hash.calculateInvokeTransactionHash({ senderAddress: transaction.sender_address,
        chainId: STARKNET_SEPOLIA_CHAIN_ID, version: transaction.version, nonce: transaction.nonce, compiledCalldata: transaction.calldata,
        resourceBounds: { l1_gas: feeBound(l1_gas), l2_gas: feeBound(l2_gas), l1_data_gas: feeBound(l1_data_gas) },
        tip: BigInt(transaction.tip), paymasterData: [], accountDeploymentData: [], nonceDataAvailabilityMode: 0, feeDataAvailabilityMode: 0 });
      const { r, s } = library.ec.starkCurve.sign(digest, settings.privateKey);
      if (r === BigInt(transaction.signature[0]!) && s === BigInt(transaction.signature[1]!)) return digest;
    },
    async broadcastInvoke(transaction) { return (await (await loadProvider()).invokeSignedTx(transaction)).transaction_hash; },
    async getReceipt(transactionHash) {
      try { return await (await loadProvider()).getTransactionReceipt(transactionHash); }
      catch (error) {
        if (typeof error === 'object' && error && 'code' in error && error.code === 29) return undefined;
        throw error;
      }
    },
    async findMintHashes(transmitter, nonce) {
      const rpc = await loadProvider();
      const [low, high] = cairoU256(nonce);
      const [used, ...rest] = await rpc.callContract({ contractAddress: transmitter, entrypoint: 'is_nonce_used', calldata: [low, high] }, 'latest');
      if (rest.length || !used || !/^0x0*[01]$/i.test(used)) throw rpcUnavailable();
      if (BigInt(used) === 0n) return undefined;

      const library = await loadSdk();
      const result = await rpc.getEvents({ address: transmitter, to_block: 'latest', chunk_size: 2,
        keys: [[library.hash.getSelectorFromName('MessageReceived')], [], [low], [high]] });
      return result.continuation_token ? [] : result.events.map(event => event.transaction_hash);
    },
  };
}
