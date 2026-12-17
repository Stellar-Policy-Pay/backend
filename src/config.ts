import { StrKey } from '@stellar/stellar-sdk';
import type { Hex } from 'viem';
import { getCctpRoute, STELLAR_CCTP_DOMAIN, type CctpRelayerSettings } from './bridge/index.js';
import { normalizeAddress } from './bridge/wire.js';
import { readGitHubWakeConfig } from './github-wake.js';
import { PUBLIC_RPC_URL } from './stellar.js';

export class ConfigError extends Error {}

const STARK_CURVE_ORDER = 0x800000000000010ffffffffffffffffb781126dcae7b2321e66a241adc64d2fn;
const normalizeWasmHash = (value: string) => value.toLowerCase().replace(/^0x/, '');

export function readConfig(env: NodeJS.ProcessEnv) {
  const variable = (name: string, fallback?: string) => {
    const value = env[name]?.trim() || fallback;
    if (!value) throw new ConfigError(`Set ${name} before starting the backend.`);
    return value;
  };
  const webUrl = (name: string, fallback?: string) => {
    const value = variable(name, fallback);
    try {
      const url = new URL(value);
      const local = url.hostname === 'localhost' || url.hostname === '127.0.0.1' || url.hostname === '[::1]';
      if (url.protocol === 'https:' || (url.protocol === 'http:' && local)) return url;
    } catch { /* use the same error for invalid URLs and unsupported protocols */ }
    throw new ConfigError(`${name} must use HTTPS or a loopback HTTP address.`);
  };

  const app = webUrl('SPP_APP_ORIGIN', 'http://localhost:3000');
  const publicRpc = webUrl('SPP_PUBLIC_STELLAR_RPC_URL', PUBLIC_RPC_URL);
  if (app.username || app.password || app.pathname !== '/' || app.search || app.hash)
    throw new ConfigError('SPP_APP_ORIGIN must be an origin without credentials, a path, or a query.');
  if (publicRpc.username || publicRpc.password || publicRpc.search || publicRpc.hash)
    throw new ConfigError('SPP_PUBLIC_STELLAR_RPC_URL must be a public endpoint without credentials or query parameters.');
  const frontendProxyToken = env.SPP_FRONTEND_PROXY_TOKEN?.trim() || undefined;
  if (frontendProxyToken && !/^[A-Za-z0-9_-]{32,128}$/.test(frontendProxyToken))
    throw new ConfigError('SPP_FRONTEND_PROXY_TOKEN must be 32 to 128 base64url characters.');

  const uri = variable('SPP_MONGODB_URI');
  const database = variable('SPP_MONGODB_DATABASE', 'stellar_policy_pay');
  const collection = variable('SPP_MONGODB_COLLECTION', 'runtime');
  if (!/^mongodb(?:\+srv)?:\/\//.test(uri)) throw new ConfigError('SPP_MONGODB_URI must be a MongoDB connection URI.');
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(database)) throw new ConfigError('SPP_MONGODB_DATABASE must be a valid MongoDB name.');
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(collection)) throw new ConfigError('SPP_MONGODB_COLLECTION must be a valid MongoDB collection name.');

  const executorSecret = variable('SPP_EXECUTOR_SECRET');
  const wasmHash = variable('SPP_TREASURY_WASM_HASH');
  const sponsorSecret = env.SPP_STELLAR_SPONSOR_SECRET?.trim() || undefined;
  const vaultV2WasmHash = env.SPP_VAULT_V2_WASM_HASH?.trim() || undefined;
  const vaultV3WasmHash = env.SPP_VAULT_V3_WASM_HASH?.trim() || undefined;
  const sponsorFeeLimit = feeLimit(env.SPP_SPONSOR_FEE_LIMIT_STROOPS, 'SPP_SPONSOR_FEE_LIMIT_STROOPS');
  if (!StrKey.isValidEd25519SecretSeed(executorSecret)) throw new ConfigError('SPP_EXECUTOR_SECRET must be a Stellar secret seed.');
  if (!/^(?:0x)?[a-f0-9]{64}$/i.test(wasmHash)) throw new ConfigError('SPP_TREASURY_WASM_HASH must be a 32-byte hex hash.');
  if (vaultV3WasmHash && !/^(?:0x)?[a-f0-9]{64}$/i.test(vaultV3WasmHash))
    throw new ConfigError('SPP_VAULT_V3_WASM_HASH must be a 32-byte hex hash.');
  if (sponsorSecret && (!StrKey.isValidEd25519SecretSeed(sponsorSecret) || sponsorSecret === executorSecret))
    throw new ConfigError('SPP_STELLAR_SPONSOR_SECRET must be a separate Stellar secret seed.');
  if (!!sponsorSecret !== !!vaultV2WasmHash || (vaultV2WasmHash && !/^(?:0x)?[a-f0-9]{64}$/i.test(vaultV2WasmHash)))
    throw new ConfigError('Configure both SPP_STELLAR_SPONSOR_SECRET and a 32-byte SPP_VAULT_V2_WASM_HASH to enable passkeys.');
  const rpcUrl = webUrl('SPP_STELLAR_RPC_URL', PUBLIC_RPC_URL).href;
  const cctp = bridgeConfig(env, rpcUrl, executorSecret, sponsorSecret);
  const telegram = telegramConfig(env);
  const merchantRecipient = env.SPP_X402_MERCHANT_RECIPIENT?.trim();
  const facilitatorApiKey = env.SPP_X402_FACILITATOR_API_KEY?.trim();
  if (merchantRecipient && !StrKey.isValidEd25519PublicKey(merchantRecipient) && !StrKey.isValidContract(merchantRecipient))
    throw new ConfigError('SPP_X402_MERCHANT_RECIPIENT must be a Stellar G or C address.');
  if (facilitatorApiKey && !merchantRecipient) throw new ConfigError('Set SPP_X402_MERCHANT_RECIPIENT for the sample x402 merchant.');

  const privateKey = variable('SPP_GENLAYER_PRIVATE_KEY');
  const contract = variable('SPP_GENLAYER_CONTRACT');
  if (!/^0x[a-f0-9]{64}$/.test(privateKey)) throw new ConfigError('SPP_GENLAYER_PRIVATE_KEY must be a lowercase 32-byte hex private key.');
  if (!/^0x[a-f0-9]{40}$/i.test(contract) || /^0x0{40}$/.test(contract))
    throw new ConfigError('SPP_GENLAYER_CONTRACT must be a valid StudioNet contract address.');

  const portText = variable('SPP_PORT', '4000');
  const port = Number(portText);
  if (!/^\d{1,5}$/.test(portText) || port < 1 || port > 65_535) throw new ConfigError('SPP_PORT must be a valid TCP port.');

  return {
    appOrigin: app.origin,
    frontendProxyToken,
    apiKeySecret: env.SPP_API_KEY_SECRET?.trim() || executorSecret,
    host: variable('SPP_HOST', '127.0.0.1'),
    port,
    mongo: { uri, database, collection },
    stellar: { rpcUrl, publicRpcUrl: publicRpc.href,
      executorSecret, wasmHash: normalizeWasmHash(wasmHash), sponsorSecret,
      vaultV2WasmHash: vaultV2WasmHash ? normalizeWasmHash(vaultV2WasmHash) : undefined,
      vaultV3WasmHash: vaultV3WasmHash ? normalizeWasmHash(vaultV3WasmHash) : undefined, sponsorFeeLimit },
    genlayer: { rpcUrl: webUrl('SPP_GENLAYER_RPC_URL', 'https://studio.genlayer.com/api').href, privateKey, contract },
    cctp, telegram, githubWake: readGitHubWakeConfig(env),
    merchant: merchantRecipient ? { recipient: merchantRecipient, facilitatorApiKey } : undefined,
  };
}

function bridgeConfig(env: NodeJS.ProcessEnv, rpcUrl: string, executorSecret: string, sponsorSecret?: string) {
  const stellarSecret = env.SPP_CCTP_STELLAR_RELAYER_SECRET?.trim();
  if (stellarSecret && (!StrKey.isValidEd25519SecretSeed(stellarSecret) || stellarSecret === executorSecret || stellarSecret === sponsorSecret))
    throw new ConfigError('SPP_CCTP_STELLAR_RELAYER_SECRET must be a separate Stellar secret seed.');
  const rawDirections = env.SPP_CCTP_VERIFIED_DIRECTIONS?.trim();
  const directions = new Set((rawDirections ? rawDirections.split(',') : []).map(entry => {
    const item = entry.trim();
    const [source, target] = item.split('-').map(Number);
    if (!/^\d+-\d+$/.test(item) || !getCctpRoute(source!) || !getCctpRoute(target!) ||
        (source === STELLAR_CCTP_DOMAIN) === (target === STELLAR_CCTP_DOMAIN))
      throw new ConfigError('SPP_CCTP_VERIFIED_DIRECTIONS must contain valid source-destination domain pairs.');
    return `${source}-${target}`;
  }));
  const evmKey = env.SPP_CCTP_EVM_RELAYER_KEY?.trim();
  const rawRpc = env.SPP_CCTP_EVM_RPC_URLS?.trim();
  if (!!evmKey !== !!rawRpc || (evmKey && !/^0x[0-9a-f]{64}$/i.test(evmKey)))
    throw new ConfigError('Configure a 32-byte SPP_CCTP_EVM_RELAYER_KEY and SPP_CCTP_EVM_RPC_URLS together.');
  const evm = rawRpc ? parseEvmRpc(rawRpc, evmKey as Hex) : [];
  const mintFeeLimit = feeLimit(env.SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS, 'SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS');
  const oneShotRaw = env.SPP_CCTP_1SHOT_URL?.trim();
  const oneShotEnabled = ['1', 'true', 'yes'].includes((env.SPP_CCTP_1SHOT_ENABLED ?? '').trim().toLowerCase());
  let oneShot: CctpRelayerSettings['oneShot'];
  if (oneShotEnabled || oneShotRaw) {
    try {
      const parsed = new URL(oneShotRaw || 'https://relayer.1shotapi.dev/relayers');
      if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(parsed.hostname)))
        throw new Error('invalid protocol');
      const delegationSecret = env.SPP_CCTP_1SHOT_DELEGATION_SECRET?.trim();
      if (delegationSecret && (delegationSecret.length < 10 || delegationSecret.length > 1024))
        throw new ConfigError('SPP_CCTP_1SHOT_DELEGATION_SECRET must be between 10 and 1024 characters.');
      oneShot = { url: parsed.href, ...(delegationSecret ? { delegationSecret } : {}) };
    } catch (error) {
      if (error instanceof ConfigError) throw error;
      throw new ConfigError('SPP_CCTP_1SHOT_URL must be an HTTPS relayer endpoint.');
    }
  }
  const relayer: CctpRelayerSettings = { ...(stellarSecret ? { stellar: { rpcUrl, secret: stellarSecret, feeLimit: mintFeeLimit } } : {}),
    evm, ...(oneShot ? { oneShot } : {}), solana: solanaConfig(env), aptos: aptosConfig(env), starknet: starknetConfig(env) };
  return { relayer, directions };
}

function feeLimit(raw: string | undefined, name: string): bigint {
  const value = raw?.trim();
  if (!value) return 1_000_000_000n;
  if (!/^[1-9]\d{0,14}$/.test(value)) throw new ConfigError(`${name} must be a positive integer in stroops.`);
  return BigInt(value);
}

function starknetConfig(env: NodeJS.ProcessEnv): CctpRelayerSettings['starknet'] {
  const rpc = env.SPP_CCTP_STARKNET_RPC_URL?.trim();
  const address = env.SPP_CCTP_STARKNET_RELAYER_ADDRESS?.trim();
  const privateKey = env.SPP_CCTP_STARKNET_RELAYER_KEY?.trim();
  const maxFeeFri = env.SPP_CCTP_STARKNET_MAX_FEE_FRI?.trim() || undefined;
  if (!rpc && !address && !privateKey && !maxFeeFri) return;
  if (!privateKey || !/^0x[0-9a-f]{1,64}$/i.test(privateKey) || BigInt(privateKey) === 0n || BigInt(privateKey) >= STARK_CURVE_ORDER)
    throw new ConfigError('SPP_CCTP_STARKNET_RELAYER_KEY must be a valid Stark curve private key.');
  if (maxFeeFri && !/^[1-9]\d{0,77}$/.test(maxFeeFri))
    throw new ConfigError('SPP_CCTP_STARKNET_MAX_FEE_FRI must be a positive integer in fri.');

  let accountAddress: string;
  try { accountAddress = normalizeAddress('starknet', address ?? '').address; }
  catch { throw new ConfigError('SPP_CCTP_STARKNET_RELAYER_ADDRESS must be a Starknet account address.'); }
  try {
    const url = new URL(rpc ?? '');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
      throw new Error('invalid protocol');
    return { rpcUrl: url.href, accountAddress, privateKey: privateKey.toLowerCase() as Hex, maxFeeFri };
  } catch { throw new ConfigError('SPP_CCTP_STARKNET_RPC_URL must use HTTPS or loopback HTTP.'); }
}

function aptosConfig(env: NodeJS.ProcessEnv): CctpRelayerSettings['aptos'] {
  const privateKey = env.SPP_CCTP_APTOS_RELAYER_KEY?.trim();
  const rpc = env.SPP_CCTP_APTOS_RPC_URL?.trim();
  if (!privateKey && !rpc) return;
  if (!privateKey || !/^0x[0-9a-f]{64}$/i.test(privateKey))
    throw new ConfigError('SPP_CCTP_APTOS_RELAYER_KEY must be a 32-byte Ed25519 key.');
  try {
    const url = new URL(rpc ?? 'https://api.testnet.aptoslabs.com/v1');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
      throw new Error('invalid protocol');
    return { rpcUrl: url.href, privateKey: privateKey as Hex };
  } catch { throw new ConfigError('SPP_CCTP_APTOS_RPC_URL must use HTTPS or loopback HTTP.'); }
}

function solanaConfig(env: NodeJS.ProcessEnv): CctpRelayerSettings['solana'] {
  const secret = env.SPP_CCTP_SOLANA_RELAYER_SECRET?.trim();
  const feeRecipient = env.SPP_CCTP_SOLANA_FEE_RECIPIENT?.trim();
  const rpc = env.SPP_CCTP_SOLANA_RPC_URL?.trim();
  if (!secret && !feeRecipient && !rpc) return;
  if (!secret || !/^0x(?:[a-f0-9]{64}|[a-f0-9]{128})$/i.test(secret) || !feeRecipient ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(feeRecipient))
    throw new ConfigError('Set a hex Solana relay secret and the Circle Solana fee recipient.');
  try {
    const url = new URL(rpc ?? 'https://api.devnet.solana.com');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
      throw new Error('invalid protocol');
    return { rpcUrl: url.href, secret, feeRecipient };
  } catch { throw new ConfigError('SPP_CCTP_SOLANA_RPC_URL must use HTTPS or loopback HTTP.'); }
}

function parseEvmRpc(raw: string, privateKey: Hex) {
  try {
    const entries: unknown = JSON.parse(raw);
    if (!entries || typeof entries !== 'object' || Array.isArray(entries)) throw new Error('map required');
    return Object.entries(entries).map(([key, value]) => {
      const domain = Number(key);
      const route = getCctpRoute(domain);
      if (route?.family !== 'evm' || String(domain) !== key || typeof value !== 'string') throw new Error('invalid domain');
      const url = new URL(value);
      if (url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname)))
        throw new Error('invalid protocol');
      return { domain, privateKey, rpcUrl: url.href };
    });
  } catch { throw new ConfigError('SPP_CCTP_EVM_RPC_URLS must map EVM CCTP domains to HTTPS or loopback RPC URLs.'); }
}

function telegramConfig(env: NodeJS.ProcessEnv) {
  const token = env.SPP_TELEGRAM_BOT_TOKEN?.trim() || undefined;
  const webhookSecret = env.SPP_TELEGRAM_WEBHOOK_SECRET?.trim();
  const botName = env.SPP_TELEGRAM_BOT_USERNAME?.trim();
  if (!token && !webhookSecret && !botName) return;
  if ((token && !/^\d{5,20}:[A-Za-z0-9_-]{16,100}$/.test(token)) ||
      !webhookSecret || !/^[A-Za-z0-9_-]{24,256}$/.test(webhookSecret) ||
      !botName || !/^[A-Za-z][A-Za-z0-9_]{2,27}bot$/i.test(botName))
    throw new ConfigError('Set a bot username and webhook secret to enable Telegram. A reply worker also requires a valid bot token.');
  return { token, webhookSecret, botName };
}
