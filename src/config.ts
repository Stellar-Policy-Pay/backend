import { StrKey } from '@stellar/stellar-sdk';
import { PUBLIC_RPC_URL } from './stellar.js';

export class ConfigError extends Error {}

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

  const uri = variable('SPP_MONGODB_URI');
  const database = variable('SPP_MONGODB_DATABASE', 'stellar_policy_pay');
  const collection = variable('SPP_MONGODB_COLLECTION', 'runtime');
  if (!/^mongodb(?:\+srv)?:\/\//.test(uri)) throw new ConfigError('SPP_MONGODB_URI must be a MongoDB connection URI.');
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(database)) throw new ConfigError('SPP_MONGODB_DATABASE must be a valid MongoDB name.');
  if (!/^[a-zA-Z0-9_-]{1,63}$/.test(collection)) throw new ConfigError('SPP_MONGODB_COLLECTION must be a valid MongoDB collection name.');

  const executorSecret = variable('SPP_EXECUTOR_SECRET');
  const wasmHash = variable('SPP_TREASURY_WASM_HASH');
  if (!StrKey.isValidEd25519SecretSeed(executorSecret)) throw new ConfigError('SPP_EXECUTOR_SECRET must be a Stellar secret seed.');
  if (!/^(?:0x)?[a-f0-9]{64}$/i.test(wasmHash)) throw new ConfigError('SPP_TREASURY_WASM_HASH must be a 32-byte hex hash.');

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
    host: variable('SPP_HOST', '127.0.0.1'),
    port,
    mongo: { uri, database, collection },
    stellar: { rpcUrl: webUrl('SPP_STELLAR_RPC_URL', PUBLIC_RPC_URL).href, publicRpcUrl: publicRpc.href, executorSecret, wasmHash },
    genlayer: { rpcUrl: webUrl('SPP_GENLAYER_RPC_URL', 'https://studio.genlayer.com/api').href, privateKey, contract },
  };
}
