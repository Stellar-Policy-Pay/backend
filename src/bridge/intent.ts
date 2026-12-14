import { Address, Contract, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { keccak256, stringToHex, type Hex } from 'viem';
import { aptosBurn, evmBurn, solanaBurn, starknetBurn } from './calls.js';
import { bridgeRoutes, CCTP_REGISTRY_VERSION, requireCctpRoute, STELLAR_CCTP_DOMAIN, STELLAR_TESTNET_CCTP_FORWARDER } from './registry.js';
import { CctpError, type CctpDepositInput, type CctpIntent, type CctpPreparedDeposit, type CctpPreparedWithdrawal, type CctpRoute, type CctpWithdrawalInput } from './types.js';
import { checkBridgeAmounts, encodeStellarHook, normalizeAddress, STANDARD_FINALITY, stellarVaultAddress, ZERO_BYTES32 } from './wire.js';

function tokenOnWire(route: CctpRoute): Hex {
  if (route.family === 'sui') return keccak256(stringToHex(route.usdc.slice(2)));
  return normalizeAddress(route.family, route.usdc).bytes32;
}

export function normalizeDestinationRecipient(domain: number, recipient: string) {
  const route = requireCctpRoute(domain);
  return normalizeAddress(route.family, recipient, true);
}

export function prepareDeposit(input: CctpDepositInput): CctpPreparedDeposit {
  const { source, destination } = bridgeRoutes(input.sourceDomain, STELLAR_CCTP_DOMAIN);
  if (source.family === 'stellar') throw new CctpError('CCTP_INVALID_ROUTE', 'Choose an external deposit source.');
  const { address: sourceAddress, bytes32: messageSender } = normalizeAddress(source.family, input.sourceAddress);
  const { address: destinationAddress } = stellarVaultAddress(input.vaultAddress);
  const { amountUnits, maxFeeUnits } = checkBridgeAmounts(input.amountUnits, input.maxFeeUnits, source.family);
  const forwarder = stellarVaultAddress(STELLAR_TESTNET_CCTP_FORWARDER).bytes32;
  if (destinationAddress === STELLAR_TESTNET_CCTP_FORWARDER || destinationAddress === destination.usdc)
    throw new CctpError('CCTP_INVALID_VAULT', 'Use your own Stellar vault as the deposit recipient.');
  const intent: CctpIntent = {
    direction: 'deposit', registryVersion: CCTP_REGISTRY_VERSION,
    sourceDomain: source.domain, destinationDomain: destination.domain, sourceAddress, destinationAddress,
    amountUnits: String(amountUnits), maxFeeUnits: String(maxFeeUnits), finalityThreshold: STANDARD_FINALITY,
    sender: normalizeAddress(source.family, source.tokenMessenger).bytes32,
    recipient: normalizeAddress(destination.family, destination.tokenMessenger).bytes32,
    destinationCaller: forwarder, burnToken: tokenOnWire(source), mintRecipient: forwarder, messageSender,
    hookData: encodeStellarHook(destinationAddress, input.transferId),
    transferId: input.transferId?.toLowerCase() as Hex | undefined,
  };
  switch (source.family) {
    case 'evm': return { intent, ...evmBurn(source, intent) };
    case 'starknet': return { intent, ...starknetBurn(source.usdc, source.tokenMessenger, intent) };
    case 'aptos': return { family: 'aptos', intent, burn: aptosBurn(intent) };
    case 'solana': return { family: 'solana', intent, burn: solanaBurn(source.tokenMessenger, source.messageTransmitter, source.usdc, intent) };
    case 'sui': return { family: 'sui', intent, burn: {
      sender: sourceAddress, amountUnits: intent.amountUnits, maxFeeUnits: intent.maxFeeUnits,
      destinationDomain: intent.destinationDomain, mintRecipient: forwarder, destinationCaller: forwarder,
      hookData: intent.hookData, finalityThreshold: STANDARD_FINALITY,
    } };
  }
}

export function prepareWithdrawal(input: CctpWithdrawalInput): CctpPreparedWithdrawal {
  const { source, destination } = bridgeRoutes(STELLAR_CCTP_DOMAIN, input.destinationDomain);
  const { amountUnits, maxFeeUnits } = checkBridgeAmounts(input.amountUnits, input.maxFeeUnits, destination.family);
  const owner = normalizeAddress('stellar', input.sourceAddress);
  const recipient = normalizeDestinationRecipient(destination.domain, input.recipient);
  const intent: CctpIntent = {
    direction: 'withdrawal', registryVersion: CCTP_REGISTRY_VERSION,
    sourceDomain: source.domain, destinationDomain: destination.domain,
    sourceAddress: owner.address, destinationAddress: recipient.address,
    amountUnits: String(amountUnits), maxFeeUnits: String(maxFeeUnits), finalityThreshold: STANDARD_FINALITY,
    sender: normalizeAddress(source.family, source.tokenMessenger).bytes32,
    recipient: normalizeAddress(destination.family, destination.tokenMessenger).bytes32,
    destinationCaller: ZERO_BYTES32, burnToken: tokenOnWire(source), mintRecipient: recipient.bytes32,
    messageSender: owner.bytes32, hookData: '0x',
  };
  return { intent, amountStellarUnits: String(amountUnits * 10n), maxFeeStellarUnits: String(maxFeeUnits * 10n) };
}

export function prepareStellarWithdrawalOperation(prepared: CctpPreparedWithdrawal, transferId: Hex, validUntil: number): xdr.Operation {
  if (!/^0x[0-9a-f]{64}$/i.test(transferId) || !Number.isSafeInteger(validUntil) || validUntil <= 0)
    throw new CctpError('CCTP_INVALID_WITHDRAWAL', 'The transfer identifier or signing expiry is invalid.');
  const vault = stellarVaultAddress(prepared.intent.sourceAddress).address;
  return new Contract(vault).call('bridge_withdraw',
    xdr.ScVal.scvBytes(Buffer.from(transferId.slice(2), 'hex')),
    nativeToScVal(BigInt(prepared.amountStellarUnits), { type: 'i128' }), xdr.ScVal.scvU32(prepared.intent.destinationDomain),
    xdr.ScVal.scvBytes(Buffer.from(prepared.intent.mintRecipient.slice(2), 'hex')),
    nativeToScVal(BigInt(prepared.maxFeeStellarUnits), { type: 'i128' }), nativeToScVal(BigInt(validUntil), { type: 'u64' }),
  );
}

export function prepareStellarMint(message: Hex, attestation: Hex): xdr.Operation {
  return new Contract(STELLAR_TESTNET_CCTP_FORWARDER).call('mint_and_forward',
    xdr.ScVal.scvBytes(Buffer.from(message.slice(2), 'hex')), xdr.ScVal.scvBytes(Buffer.from(attestation.slice(2), 'hex')),
  );
}
