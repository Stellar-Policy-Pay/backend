import { createHash } from 'node:crypto';
import { Keypair } from '@stellar/stellar-sdk';
import type { Hex } from 'viem';
import { CctpError, type CctpAptosScript } from './types.js';
import { asHex } from './wire.js';

// Aptos transaction and authenticator variants in the Aptos core BCS format.
const SCRIPT_PAYLOAD = 0;
const U8_VECTOR_ARGUMENT = 4;
const ED25519_AUTHENTICATOR = 0;
const APTOS_TESTNET_CHAIN_ID = 2;
const MAX_GAS_AMOUNT = 200_000n;
const RAW_TRANSACTION_PREFIX = createHash('sha3-256').update('APTOS::RawTransaction').digest();

function uleb128(value: number): Buffer {
  const bytes: number[] = [];
  do {
    const byte = value % 128;
    value = Math.floor(value / 128);
    bytes.push(value > 0 ? byte + 128 : byte);
  } while (value > 0);
  return Buffer.from(bytes);
}

function u64(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function vector(bytes: Uint8Array): Uint8Array[] {
  return [uleb128(bytes.length), bytes];
}

function scriptPayload(script: CctpAptosScript): Buffer {
  const args = script.functionArguments.map(arg => {
    if (arg.type !== 'vector_u8') throw new CctpError('CCTP_MINT_JOURNAL_INVALID', 'The Aptos receive script requires byte-vector arguments.', 409);
    return [Buffer.from([U8_VECTOR_ARGUMENT]), ...vector(Buffer.from(arg.value.slice(2), 'hex'))];
  });
  return Buffer.concat([Buffer.from([SCRIPT_PAYLOAD]), ...vector(Buffer.from(script.bytecode.slice(2), 'hex')),
    Buffer.from([0]), uleb128(args.length), ...args.flat()]);
}

export function createAptosWireSigner(privateKey: Hex) {
  if (!/^0x[0-9a-f]{64}$/i.test(privateKey)) throw new CctpError('CCTP_INVALID_RELAYER', 'The Aptos relayer requires a 32-byte Ed25519 private key.');
  const signer = Keypair.fromRawEd25519Seed(Buffer.from(privateKey.slice(2), 'hex'));
  const publicKey = signer.rawPublicKey();
  const sender = createHash('sha3-256').update(publicKey).update(Buffer.from([0])).digest();
  const auth = Buffer.concat([Buffer.from([ED25519_AUTHENTICATOR]), ...vector(publicKey), uleb128(64)]);
  const signingBytes = (raw: Uint8Array) => Buffer.concat([RAW_TRANSACTION_PREFIX, raw]);

  return {
    address: asHex(sender),
    signMint(script: CctpAptosScript, sequence: bigint, gasPrice: bigint, expiresAt: number) {
      const raw = Buffer.concat([sender, u64(sequence), scriptPayload(script), u64(MAX_GAS_AMOUNT), u64(gasPrice),
        u64(BigInt(expiresAt) / 1_000n), Buffer.from([APTOS_TESTNET_CHAIN_ID])]);
      const signature = signer.sign(signingBytes(raw));
      return { signed: asHex(Buffer.concat([raw, auth, signature])), simulation: asHex(Buffer.concat([raw, auth, Buffer.alloc(64)])) };
    },
    verifies(signed: Hex, script: CctpAptosScript, expiresAt: number): boolean {
      const bytes = Buffer.from(signed.slice(2), 'hex');
      const expected = scriptPayload(script);
      const payloadEnd = 40 + expected.length;
      const rawEnd = payloadEnd + 25;
      return bytes.length === rawEnd + auth.length + 64 && bytes.subarray(0, 32).equals(sender) &&
        bytes.subarray(40, payloadEnd).equals(expected) && bytes[rawEnd - 1] === APTOS_TESTNET_CHAIN_ID &&
        bytes.readBigUInt64LE(payloadEnd + 16) * 1_000n === BigInt(expiresAt) &&
        bytes.subarray(rawEnd, rawEnd + auth.length).equals(auth) && signer.verify(signingBytes(bytes.subarray(0, rawEnd)), bytes.subarray(-64));
    },
  };
}
