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

test('normalizes accepted WASM digests and verified CCTP domain pairs', () => {
  const config = readConfig({ ...env, SPP_TREASURY_WASM_HASH: '0X' + 'F'.repeat(64),
    SPP_VAULT_V2_WASM_HASH: '0X' + 'A'.repeat(64),
    SPP_STELLAR_SPONSOR_SECRET: Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).secret(),
    SPP_CCTP_VERIFIED_DIRECTIONS: '06-027, 27-006',
  });
  expect(config.stellar.wasmHash).toBe('f'.repeat(64));
  expect(config.stellar.vaultV2WasmHash).toBe('a'.repeat(64));
  expect([...config.cctp.directions]).toEqual(['6-27', '27-6']);
});

test('uses a 100 XLM sponsor fee cap and accepts explicit overrides', () => {
  const sponsor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).secret();
  const stellarRelay = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret();
  const base = readConfig({ ...env, SPP_STELLAR_SPONSOR_SECRET: sponsor, SPP_VAULT_V2_WASM_HASH: 'c'.repeat(64),
    SPP_CCTP_STELLAR_RELAYER_SECRET: stellarRelay });
  expect(base.stellar.sponsorFeeLimit).toBe(1_000_000_000n);
  expect(base.cctp.relayer.stellar?.feeLimit).toBe(1_000_000_000n);
  const custom = readConfig({ ...env, SPP_STELLAR_SPONSOR_SECRET: sponsor, SPP_VAULT_V2_WASM_HASH: 'c'.repeat(64),
    SPP_CCTP_STELLAR_RELAYER_SECRET: stellarRelay, SPP_SPONSOR_FEE_LIMIT_STROOPS: '2500000000',
    SPP_CCTP_STELLAR_MINT_FEE_LIMIT_STROOPS: '3000000000' });
  expect(custom.stellar.sponsorFeeLimit).toBe(2_500_000_000n);
  expect(custom.cctp.relayer.stellar?.feeLimit).toBe(3_000_000_000n);
});

test.each(['0', '-1', 'not-a-number', '1000000000000000'])('rejects an invalid sponsor fee cap %s', value => {
  expect(() => readConfig({ ...env, SPP_SPONSOR_FEE_LIMIT_STROOPS: value })).toThrow('SPP_SPONSOR_FEE_LIMIT_STROOPS');
});

test.each([
  ['SPP_APP_ORIGIN', 'https://wrong.example/path'], ['SPP_APP_ORIGIN', 'a broken URL'], ['SPP_PORT', '99999'],
  ['SPP_PUBLIC_STELLAR_RPC_URL', 'https://public.example/?apiKey=sensitive'], ['SPP_STELLAR_RPC_URL', 'http://insecure.example/'],
  ['SPP_MONGODB_URI', 'invalid'], ['SPP_MONGODB_DATABASE', 'invalid.name'], ['SPP_EXECUTOR_SECRET', 'invalid'],
  ['SPP_TREASURY_WASM_HASH', 'invalid'], ['SPP_GENLAYER_PRIVATE_KEY', 'invalid'], ['SPP_GENLAYER_CONTRACT', 'invalid'],
  ['SPP_FRONTEND_PROXY_TOKEN', 'too-short'],
] as const)('rejects %s configuration without disclosing its value', (name, value) => {
  expect(() => readConfig({ ...env, [name]: value })).toThrow(name);
});

test('requires explicit credentials to start the backend', () => {
  expect(() => readConfig({})).toThrow('Set SPP_MONGODB_URI');
});

test('enables funded capabilities with separately scoped configuration', () => {
  const sponsor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 6)).secret();
  const stellarRelay = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret();
  const merchant = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8)).publicKey();
  const config = readConfig({ ...env, SPP_STELLAR_SPONSOR_SECRET: sponsor, SPP_VAULT_V2_WASM_HASH: 'c'.repeat(64),
    SPP_CCTP_STELLAR_RELAYER_SECRET: stellarRelay, SPP_CCTP_VERIFIED_DIRECTIONS: '6-27,27-5',
    SPP_CCTP_EVM_RELAYER_KEY: '0x' + '11'.repeat(32), SPP_CCTP_EVM_RPC_URLS: '{"6":"https://base.example"}',
    SPP_CCTP_SOLANA_RELAYER_SECRET: '0x' + '22'.repeat(32), SPP_CCTP_SOLANA_FEE_RECIPIENT: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
    SPP_X402_MERCHANT_RECIPIENT: merchant, SPP_X402_FACILITATOR_API_KEY: 'test-key',
    SPP_TELEGRAM_BOT_USERNAME: 'TestPolicyBot', SPP_TELEGRAM_BOT_TOKEN: '123456:' + 'T'.repeat(24),
    SPP_TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(32), SPP_GITHUB_WAKE_TOKEN: 'test-gh-token' });
  expect(config.stellar.sponsorSecret).toBe(sponsor);
  expect([...config.cctp.directions]).toEqual(['6-27', '27-5']);
  expect(config.cctp.relayer).toMatchObject({ stellar: { secret: stellarRelay }, evm: [{ domain: 6, rpcUrl: 'https://base.example/' }],
    solana: { rpcUrl: 'https://api.devnet.solana.com/' } });
  expect(config.telegram?.botName).toBe('TestPolicyBot');
  expect(config.merchant?.recipient).toBe(merchant);
  expect(config.githubWake?.repository).toBe('Stellar-Policy-Pay/backend');
});

test.each([
  [{ SPP_STELLAR_SPONSOR_SECRET: env.SPP_EXECUTOR_SECRET }, 'SPP_STELLAR_SPONSOR_SECRET'],
  [{ SPP_VAULT_V2_WASM_HASH: 'c'.repeat(64) }, 'SPP_VAULT_V2_WASM_HASH'],
  [{ SPP_CCTP_STELLAR_RELAYER_SECRET: env.SPP_EXECUTOR_SECRET }, 'SPP_CCTP_STELLAR_RELAYER_SECRET'],
  [{ SPP_CCTP_VERIFIED_DIRECTIONS: '1-6' }, 'SPP_CCTP_VERIFIED_DIRECTIONS'],
  [{ SPP_CCTP_EVM_RELAYER_KEY: '0x' + '12'.repeat(32) }, 'SPP_CCTP_EVM_RELAYER_KEY'],
  [{ SPP_CCTP_EVM_RELAYER_KEY: '0x' + '12'.repeat(32), SPP_CCTP_EVM_RPC_URLS: '{"27":"https://example.com"}' }, 'SPP_CCTP_EVM_RPC_URLS'],
  [{ SPP_CCTP_SOLANA_RPC_URL: 'https://solana.example' }, 'Solana relay secret'],
  [{ SPP_TELEGRAM_BOT_USERNAME: 'TestPolicyBot' }, 'enable Telegram'],
  [{ SPP_X402_MERCHANT_RECIPIENT: 'invalid' }, 'SPP_X402_MERCHANT_RECIPIENT'],
  [{ SPP_X402_FACILITATOR_API_KEY: 'test' }, 'SPP_X402_MERCHANT_RECIPIENT'],
] as const)('rejects incomplete or crossed Full Orbit capability options', (options, error) => {
  expect(() => readConfig({ ...env, ...options })).toThrow(error);
});

const starknetEnv = {
  SPP_CCTP_STARKNET_RPC_URL: 'https://starknet-sepolia.example/rpc/v0_10',
  SPP_CCTP_STARKNET_RELAYER_ADDRESS: '0x12',
  SPP_CCTP_STARKNET_RELAYER_KEY: '0x45',
};

test('a Telegram webhook receiver can use the webhook secret without the BotFather token', () => {
  expect(readConfig({ ...env, SPP_TELEGRAM_BOT_USERNAME: 'TestPolicyBot', SPP_TELEGRAM_WEBHOOK_SECRET: 'a'.repeat(32) }).telegram)
    .toEqual({ botName: 'TestPolicyBot', webhookSecret: 'a'.repeat(32), token: undefined });
});

test('configures the Starknet Sepolia payer and optional fee cap', () => {
  expect(readConfig({ ...env, ...starknetEnv, SPP_CCTP_STARKNET_MAX_FEE_FRI: '100' }).cctp.relayer).toMatchObject({
    starknet: { rpcUrl: starknetEnv.SPP_CCTP_STARKNET_RPC_URL, accountAddress: `0x${'12'.padStart(64, '0')}`,
      privateKey: '0x45', maxFeeFri: '100' },
  });
});

test.each([
  ['SPP_CCTP_STARKNET_RPC_URL', '', 'SPP_CCTP_STARKNET_RPC_URL'],
  ['SPP_CCTP_STARKNET_RPC_URL', 'http://starknet.example/rpc', 'SPP_CCTP_STARKNET_RPC_URL'],
  ['SPP_CCTP_STARKNET_RELAYER_ADDRESS', '0x0', 'SPP_CCTP_STARKNET_RELAYER_ADDRESS'],
  ['SPP_CCTP_STARKNET_RELAYER_KEY', '0x0', 'SPP_CCTP_STARKNET_RELAYER_KEY'],
  ['SPP_CCTP_STARKNET_MAX_FEE_FRI', '0', 'SPP_CCTP_STARKNET_MAX_FEE_FRI'],
] as const)('rejects an invalid Starknet relay option %s', (name, value, error) => {
  expect(() => readConfig({ ...env, ...starknetEnv, [name]: value })).toThrow(error);
});
