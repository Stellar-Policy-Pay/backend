import { Keypair } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { readConfig } from '../src/config.js';

const env = {
  SPP_MONGODB_URI: 'mongodb://localhost:27017',
  SPP_EXECUTOR_SECRET: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 5)).secret(),
  SPP_TREASURY_WASM_HASH: 'f'.repeat(64),
  SPP_GENLAYER_PRIVATE_KEY: '0x' + 'a'.repeat(64),
  SPP_GENLAYER_CONTRACT: '0x' + 'b'.repeat(40),
};

test('backend configuration chooses a separate public RPC URL and browser origin', () => {
  const config = readConfig({ ...env, SPP_STELLAR_RPC_URL: 'https://example.com/internal-path', SPP_APP_ORIGIN: 'https://pay.example' });
  expect(config).toMatchObject({ appOrigin: 'https://pay.example', host: '127.0.0.1', port: 4000, mongo: { database: 'stellar_policy_pay' },
    stellar: { rpcUrl: 'https://example.com/internal-path', publicRpcUrl: 'https://soroban-testnet.stellar.org/' } });
});

test.each([
  ['SPP_APP_ORIGIN', 'https://wrong.example/path'], ['SPP_APP_ORIGIN', 'a broken URL'], ['SPP_PORT', '99999'],
  ['SPP_PUBLIC_STELLAR_RPC_URL', 'https://public.example/?apiKey=sensitive'], ['SPP_STELLAR_RPC_URL', 'http://insecure.example/'],
  ['SPP_MONGODB_URI', 'invalid'], ['SPP_MONGODB_DATABASE', 'invalid.name'], ['SPP_EXECUTOR_SECRET', 'invalid'],
  ['SPP_TREASURY_WASM_HASH', 'invalid'], ['SPP_GENLAYER_PRIVATE_KEY', 'invalid'], ['SPP_GENLAYER_CONTRACT', 'invalid'],
] as const)('rejects %s configuration without disclosing its value', (name, value) => {
  expect(() => readConfig({ ...env, [name]: value })).toThrow(name);
});

test('requires explicit credentials to start the backend', () => {
  expect(() => readConfig({})).toThrow('Set SPP_MONGODB_URI');
});
