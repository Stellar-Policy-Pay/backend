import { createHash, randomUUID } from 'node:crypto';
import { ed25519 } from '@noble/curves/ed25519.js';
import { z } from 'zod';
import { SOLANA_TOKEN_PROGRAM, type CctpSolanaInstruction, type SolanaMintReceipt, type SolanaMintTransport } from './solana.js';
import { CctpError } from './types.js';
import { decodeBase58 } from './wire.js';

const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const COMPUTE_BUDGET = 'ComputeBudget111111111111111111111111111111';
const MAX_RPC_RESPONSE = 1_048_576;
const MAX_TRANSACTION_SIZE = 1232;
// The pinned library implements the consensus-compatible decoding flag at runtime.
const compressedPoint = ed25519.ExtendedPoint as typeof ed25519.ExtendedPoint & { fromHex(bytes: Uint8Array, zip215: boolean): unknown };

export interface SolanaRelaySettings {
  rpcUrl: string;
  secret: string;
  feeRecipient: string;
}

function encodeBase58(bytes: Uint8Array) {
  let number = BigInt('0x' + Buffer.from(bytes).toString('hex'));
  let value = '';
  while (number > 0n) {
    value = BASE58[Number(number % 58n)] + value;
    number /= 58n;
  }
  const first = bytes.findIndex(byte => byte !== 0);
  return '1'.repeat(first < 0 ? bytes.length : first) + value;
}

async function deriveProgramAddress(program: string, seeds: readonly Uint8Array[]) {
  if (seeds.length >= 16 || seeds.some(seed => seed.length > 32)) throw new Error('Invalid Solana program address seeds.');
  const programId = decodeBase58(program, 32);
  for (let bump = 255; bump > 0; bump--) {
    const digest = createHash('sha256').update(Buffer.concat([...seeds, Buffer.of(bump), programId,
      Buffer.from('ProgramDerivedAddress')])).digest();
    try { compressedPoint.fromHex(digest, true); }
    catch { return encodeBase58(digest); }
  }
  throw new Error('Solana program address unavailable.');
}

function compactLength(length: number) {
  if (length < 128) return Buffer.of(length);
  return Buffer.of((length & 127) | 128, length >> 7);
}

function message(feePayer: string, blockhash: string, instructions: readonly CctpSolanaInstruction[]) {
  const metas = new Map<string, number>([[feePayer, 3]]);
  for (const instruction of instructions) {
    for (const account of instruction.accounts) metas.set(account.address, (metas.get(account.address) ?? 0) | account.role);
    if (!metas.has(instruction.programAddress)) metas.set(instruction.programAddress, 0);
  }
  const accounts = [...metas].sort((a, b) => b[1] - a[1]);
  if (accounts.length > 127 || accounts.some(([address, role]) => role >= 2 && address !== feePayer))
    throw new CctpError('CCTP_SOLANA_AUTH', 'The mint must use the configured Solana fee payer as its only signer.');
  const indexes = new Map(accounts.map(([address], index) => [address, index]));
  const compiled = instructions.map(instruction => Buffer.concat([
    Buffer.of(indexes.get(instruction.programAddress)!),
    compactLength(instruction.accounts.length), Buffer.from(instruction.accounts.map(account => indexes.get(account.address)!)),
    compactLength(instruction.data.length), instruction.data,
  ]));
  return Buffer.concat([Buffer.of(1, 0, accounts.filter(([, role]) => role === 0).length),
    compactLength(accounts.length), ...accounts.map(([address]) => decodeBase58(address, 32)),
    decodeBase58(blockhash, 32), compactLength(instructions.length), ...compiled]);
}

const budgetLimit = (): CctpSolanaInstruction => {
  const data = Buffer.alloc(5);
  data[0] = 2;
  data.writeUInt32LE(800_000, 1);
  return { programAddress: COMPUTE_BUDGET, accounts: [], data };
};

const blockhashSchema = z.object({ value: z.object({ blockhash: z.string().max(44), lastValidBlockHeight: z.number().int().positive().optional() }) });
const infoSchema = z.object({ value: z.object({ owner: z.string(), data: z.unknown() }).nullable() });
const tokenAccountSchema = z.object({ parsed: z.object({
  type: z.literal('account'), info: z.object({ mint: z.string(), state: z.literal('initialized') }),
}) });

export function createSolanaRpcTransport(settings: SolanaRelaySettings, fetcher: typeof fetch = fetch): SolanaMintTransport {
  if (!/^0x(?:[0-9a-fA-F]{64}|[0-9a-fA-F]{128})$/.test(settings.secret))
    throw new Error('The Solana relay keypair must use 32 or 64 hex bytes.');
  const secret = Buffer.from(settings.secret.slice(2), 'hex');
  const seed = secret.subarray(0, 32);
  const publicKey = Buffer.from(ed25519.getPublicKey(seed));
  if (secret.length === 64 && !publicKey.equals(secret.subarray(32)))
    throw new Error('The Solana relay keypair must contain the matching public key.');
  const feePayer = encodeBase58(publicKey);
  decodeBase58(settings.feeRecipient, 32);

  async function read(method: string, params: readonly unknown[]) {
    const id = randomUUID();
    try {
      const response = await fetcher(settings.rpcUrl, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      if (!response.ok || Number(response.headers.get('content-length')) > MAX_RPC_RESPONSE) throw new Error('RPC unavailable.');
      const body = await response.text();
      if (body.length > MAX_RPC_RESPONSE) throw new Error('RPC receipt too large.');
      const decoded = z.object({ jsonrpc: z.literal('2.0'), id: z.literal(id), result: z.unknown(), error: z.unknown().optional() })
        .parse(JSON.parse(body));
      if (decoded.error || decoded.result === undefined) throw new Error('RPC failed.');
      return decoded.result;
    } catch { throw new CctpError('CCTP_SOLANA_RPC', 'The Solana Devnet relayer did not return a usable response.', 503); }
  }

  return {
    feePayer, deriveProgramAddress,
    async getGenesisHash() { return z.string().parse(await read('getGenesisHash', [])); },
    async getTokenMessengerFeeRecipient() { return settings.feeRecipient; },
    async getTokenAccountMint(address) {
      const { value } = infoSchema.parse(await read('getAccountInfo', [address, { encoding: 'jsonParsed', commitment: 'finalized' }]));
      if (value?.owner !== SOLANA_TOKEN_PROGRAM) return undefined;
      const token = tokenAccountSchema.safeParse(value.data);
      return token.success ? token.data.parsed.info.mint : undefined;
    },
    async signMint(instruction) {
      const { value } = blockhashSchema.parse(await read('getLatestBlockhash', [{ commitment: 'confirmed' }]));
      const unsigned = message(feePayer, value.blockhash, [budgetLimit(), instruction]);
      const signature = ed25519.sign(unsigned, seed);
      const wire = Buffer.concat([Buffer.of(1), signature, unsigned]);
      if (wire.length > MAX_TRANSACTION_SIZE) throw new CctpError('CCTP_SOLANA_SIZE', 'The mint exceeds the Solana transaction packet limit.', 409);
      return { transactionHash: encodeBase58(signature), signedTransaction: wire.toString('base64'),
        lastValidBlockHeight: value.lastValidBlockHeight };
    },
    async assertSignedMint(instruction, signedTransaction, transactionHash) {
      const invalidJournal = () => new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved Solana mint envelope is invalid.', 409);
      if (signedTransaction.length > Math.ceil(MAX_TRANSACTION_SIZE / 3) * 4) throw invalidJournal();
      const wire = Buffer.from(signedTransaction, 'base64');
      const signature = wire.subarray(1, 65);
      const unsigned = wire.subarray(65);
      const blockhashOffset = 4 + (unsigned[3] ?? 0) * 32;
      const blockhash = unsigned.subarray(blockhashOffset, blockhashOffset + 32);
      if (wire.length > MAX_TRANSACTION_SIZE || wire[0] !== 1 || wire.toString('base64') !== signedTransaction ||
          blockhash.length !== 32 || encodeBase58(signature) !== transactionHash ||
          !unsigned.equals(message(feePayer, encodeBase58(blockhash), [budgetLimit(), instruction])) ||
          !ed25519.verify(signature, unsigned, publicKey)) throw invalidJournal();
    },
    async sendSignedTransaction(signedTransaction) {
      return z.string().parse(await read('sendTransaction', [signedTransaction, { encoding: 'base64', preflightCommitment: 'confirmed' }]));
    },
    async getTransaction(hash) {
      const receipt = await read('getTransaction', [hash, { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 }]);
      return (receipt as SolanaMintReceipt | null) ?? undefined;
    },
    async getBlockHeight() {
      return z.number().int().nonnegative().parse(await read('getBlockHeight', [{ commitment: 'finalized' }]));
    },
  };
}
