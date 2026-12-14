import { StrKey } from '@stellar/stellar-sdk';
import { getAddress, isAddress, type Hex } from 'viem';
import { CctpError, type CctpFamily, type CctpRecipient } from './types.js';

export const STANDARD_FINALITY = 2000;
export const ZERO_BYTES32: Hex = `0x${'00'.repeat(32)}`;
export const STARKNET_FIELD_MODULUS = (1n << 251n) + (17n << 192n) + 1n;
const U64_LIMIT = (1n << 64n) - 1n;
const STELLAR_CANONICAL_LIMIT = ((1n << 127n) - 1n) / 10n;
const STARKNET_ADDRESS_LIMIT = (1n << 251n) - 256n;
const BASE58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function asHex(bytes: Uint8Array): Hex {
  return `0x${Buffer.from(bytes).toString('hex')}`;
}

export function parseAmount(value: string, family?: CctpFamily, allowZero = false): bigint {
  if (!/^(?:0|[1-9][0-9]{0,37})$/.test(value))
    throw new CctpError('CCTP_INVALID_AMOUNT', 'Use whole CCTP USDC units with six decimals of precision.');
  const amount = BigInt(value);
  const limit = family === 'solana' || family === 'aptos' || family === 'sui' ? U64_LIMIT : STELLAR_CANONICAL_LIMIT;
  if ((!allowZero && amount === 0n) || amount > limit)
    throw new CctpError('CCTP_INVALID_AMOUNT', 'The CCTP amount is outside the supported range.');
  return amount;
}

export function checkBridgeAmounts(amount: string, fee: string, family?: CctpFamily) {
  const amountUnits = parseAmount(amount, family);
  const maxFeeUnits = parseAmount(fee, family, true);
  if (maxFeeUnits >= amountUnits)
    throw new CctpError('CCTP_INVALID_FEE', 'The maximum fee must be smaller than the amount being transferred.');
  return { amountUnits, maxFeeUnits };
}

export function decodeBase58(value: string, size: number): Buffer {
  if (!value || value.length > Math.ceil(size * Math.log(256) / Math.log(58)))
    throw new Error('Invalid base58 value.');
  let number = 0n;
  for (const letter of value) {
    const digit = BASE58.indexOf(letter);
    if (digit < 0) throw new Error('Invalid base58 value.');
    number = number * 58n + BigInt(digit);
  }
  const zeros = /^1*/.exec(value)![0].length;
  const remaining = number === 0n ? Buffer.alloc(0) : Buffer.from(number.toString(16).padStart(Math.ceil(number.toString(16).length / 2) * 2, '0'), 'hex');
  if (zeros + remaining.length !== size) throw new Error('Invalid base58 length.');
  return Buffer.concat([Buffer.alloc(zeros), remaining]);
}

function hexAddress(value: string, limit = 1n << 256n): Hex {
  if (!/^0x[0-9a-f]{1,64}$/i.test(value) || BigInt(value) === 0n || BigInt(value) >= limit)
    throw new Error('Invalid address.');
  return `0x${value.slice(2).toLowerCase().padStart(64, '0')}`;
}

export function normalizeAddress(family: CctpFamily, value: string, asDestination = false): CctpRecipient {
  try {
    if (family === 'evm') {
      if (!isAddress(value)) throw new Error('Invalid EVM address.');
      return { address: getAddress(value), bytes32: hexAddress(value), kind: 'account' };
    }
    if (family === 'stellar') {
      const bytes = StrKey.isValidContract(value) ? StrKey.decodeContract(value) : StrKey.decodeEd25519PublicKey(value);
      return { address: value, bytes32: asHex(bytes), kind: 'account' };
    }
    if (family === 'solana') {
      const bytes32 = asHex(decodeBase58(value, 32));
      if (bytes32 === ZERO_BYTES32) throw new Error('Invalid Solana address.');
      return { address: value, bytes32, kind: asDestination ? 'solana_usdc_token_account' : 'account' };
    }
    const bytes32 = hexAddress(value, family === 'starknet' ? STARKNET_ADDRESS_LIMIT : undefined);
    return { address: bytes32, bytes32, kind: 'account' };
  } catch {
    throw new CctpError('CCTP_INVALID_ADDRESS', 'Enter a valid address for the selected network.');
  }
}

export function stellarVaultAddress(address: string): CctpRecipient {
  if (!StrKey.isValidContract(address))
    throw new CctpError('CCTP_INVALID_VAULT', 'Enter a Stellar vault contract address.');
  return normalizeAddress('stellar', address);
}

export function encodeStellarHook(vault: string, transferId?: Hex): Hex {
  stellarVaultAddress(vault);
  if (transferId !== undefined && !/^0x[0-9a-f]{64}$/i.test(transferId))
    throw new CctpError('CCTP_INVALID_TRANSFER_ID', 'Use a 32-byte CCTP transfer identifier.');
  const recipient = Buffer.from(vault, 'ascii');
  const header = Buffer.alloc(32);
  header.writeUInt32BE(recipient.length, 28);
  return asHex(Buffer.concat([header, recipient, Buffer.from(transferId?.slice(2) ?? '', 'hex')]));
}

export function normalizeTransactionHash(family: CctpFamily, value: string): string {
  try {
    if (family === 'solana' || family === 'sui') {
      const bytes = decodeBase58(value, family === 'solana' ? 64 : 32);
      if (bytes.every(byte => byte === 0)) throw new Error('Invalid transaction hash.');
      return value;
    }
    if (family === 'starknet') return hexAddress(value, STARKNET_FIELD_MODULUS);
    const bare = value.replace(/^0x/i, '');
    if (!/^[0-9a-f]{64}$/i.test(bare) || /^0+$/.test(bare) || (family !== 'stellar' && !/^0x/i.test(value)))
      throw new Error('Invalid transaction hash.');
    return family === 'stellar' ? bare.toLowerCase() : `0x${bare.toLowerCase()}`;
  } catch {
    throw new CctpError('CCTP_INVALID_TRANSACTION_HASH', 'Enter a valid transaction hash for the selected network.');
  }
}
