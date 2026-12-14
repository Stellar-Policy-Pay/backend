import { createHash } from 'node:crypto';
import { encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { APTOS_TESTNET_BURN_WITH_HOOK, APTOS_TESTNET_RECEIVE_MESSAGE } from './aptos-scripts.js';
import type { CctpAptosScript, CctpEvmCall, CctpIntent, CctpSolanaBurn, CctpStarknetCall, CctpVerifiedAttestation, EvmCctpRoute } from './types.js';
import { asHex } from './wire.js';

const cctpAbi = parseAbi([
  'function approve(address spender, uint256 amount) returns (bool)',
  'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
  'function receiveMessage(bytes message, bytes attestation) returns (bool)',
]);

export function evmBurn(route: EvmCctpRoute, intent: CctpIntent) {
  const amount = BigInt(intent.amountUnits);
  const approval: CctpEvmCall = { to: route.usdc, value: '0x0', data: encodeFunctionData({
    abi: cctpAbi, functionName: 'approve', args: [route.tokenMessenger, amount],
  }) };
  const burn: CctpEvmCall = { to: route.tokenMessenger, value: '0x0', data: encodeFunctionData({
    abi: cctpAbi, functionName: 'depositForBurnWithHook',
    args: [amount, intent.destinationDomain, intent.mintRecipient, route.usdc, intent.destinationCaller,
      BigInt(intent.maxFeeUnits), intent.finalityThreshold, intent.hookData],
  }) };
  return { family: 'evm' as const, chainId: route.chainId, approval, burn };
}

export function evmMint(transmitter: Address, { message, attestation }: Pick<CctpVerifiedAttestation, 'message' | 'attestation'>): CctpEvmCall {
  return { to: transmitter, value: '0x0', data: encodeFunctionData({
    abi: cctpAbi, functionName: 'receiveMessage', args: [message, attestation],
  }) };
}

function felt(value: bigint | number | Hex): Hex {
  return `0x${BigInt(value).toString(16)}`;
}

export function cairoU256(value: bigint | Hex): [Hex, Hex] {
  const number = BigInt(value);
  return [felt(number & ((1n << 128n) - 1n)), felt(number >> 128n)];
}

export function cairoBytes(value: Hex): Hex[] {
  const bytes = Buffer.from(value.slice(2), 'hex');
  const length = Math.floor(bytes.length / 31);
  const words = Array.from({ length }, (_, i) => felt(asHex(bytes.subarray(i * 31, (i + 1) * 31))));
  const tail = bytes.subarray(length * 31);
  return [felt(length), ...words, tail.length > 0 ? felt(asHex(tail)) : '0x0', felt(tail.length)];
}

export function starknetBurn(token: string, messenger: string, intent: CctpIntent) {
  const amount = cairoU256(BigInt(intent.amountUnits));
  const approval: CctpStarknetCall = { contractAddress: token, entrypoint: 'approve', calldata: [felt(messenger as Hex), ...amount] };
  const burn: CctpStarknetCall = {
    contractAddress: messenger, entrypoint: 'deposit_for_burn_with_hook',
    calldata: [...amount, felt(intent.destinationDomain), ...cairoU256(intent.mintRecipient), felt(token as Hex),
      ...cairoU256(intent.destinationCaller), ...cairoU256(BigInt(intent.maxFeeUnits)), felt(intent.finalityThreshold), ...cairoBytes(intent.hookData)],
  };
  return { family: 'starknet' as const, approval, burn };
}

export function starknetMint(transmitter: string, { message, attestation }: Pick<CctpVerifiedAttestation, 'message' | 'attestation'>): CctpStarknetCall {
  return { contractAddress: transmitter, entrypoint: 'receive_message', calldata: [...cairoBytes(message), ...cairoBytes(attestation)] };
}

export function aptosBurn(intent: CctpIntent): CctpAptosScript {
  return {
    bytecode: APTOS_TESTNET_BURN_WITH_HOOK,
    functionArguments: [
      { type: 'u64', value: intent.amountUnits }, { type: 'u32', value: String(intent.destinationDomain) },
      { type: 'address', value: intent.mintRecipient }, { type: 'address', value: intent.destinationCaller },
      { type: 'address', value: intent.burnToken }, { type: 'u64', value: intent.maxFeeUnits },
      { type: 'u32', value: String(intent.finalityThreshold) }, { type: 'vector_u8', value: intent.hookData },
    ],
  };
}

export function aptosMint({ message, attestation }: CctpVerifiedAttestation): CctpAptosScript {
  return {
    bytecode: APTOS_TESTNET_RECEIVE_MESSAGE,
    functionArguments: [{ type: 'vector_u8', value: message }, { type: 'vector_u8', value: attestation }],
  };
}

function anchorDiscriminator(instruction: string): Buffer {
  return createHash('sha256').update(`global:${instruction}`).digest().subarray(0, 8);
}

function u32le(value: number): Buffer {
  const buffer = Buffer.alloc(4);
  buffer.writeUInt32LE(value);
  return buffer;
}

function u64le(value: string): Buffer {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

function borshBytes(value: Hex): Buffer {
  const data = Buffer.from(value.slice(2), 'hex');
  return Buffer.concat([u32le(data.length), data]);
}

export function solanaBurn(programAddress: string, messageTransmitter: string, usdcMint: string, intent: CctpIntent): CctpSolanaBurn {
  const data = asHex(Buffer.concat([
    anchorDiscriminator('deposit_for_burn_with_hook'), u64le(intent.amountUnits), u32le(intent.destinationDomain),
    Buffer.from(intent.mintRecipient.slice(2), 'hex'), Buffer.from(intent.destinationCaller.slice(2), 'hex'),
    u64le(intent.maxFeeUnits), u32le(intent.finalityThreshold), borshBytes(intent.hookData),
  ]));
  return { programAddress, messageTransmitter, usdcMint, owner: intent.sourceAddress, destinationDomain: intent.destinationDomain, data };
}

export function solanaMint({ message, attestation }: CctpVerifiedAttestation): { data: Hex } {
  return { data: asHex(Buffer.concat([anchorDiscriminator('receive_message'), borshBytes(message), borshBytes(attestation)])) };
}
