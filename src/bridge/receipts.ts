import { Address, scValToNative, StrKey, type xdr } from '@stellar/stellar-sdk';
import { decodeEventLog, parseAbiItem, type Hex } from 'viem';
import { USDC_ISSUER } from '../domain.js';
import type { CctpPreparedMint } from './types.js';
import { asHex, STANDARD_FINALITY } from './wire.js';

export const EVM_MESSAGE_RECEIVED = parseAbiItem(
  'event MessageReceived(address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)',
);
const cctpEvents = [EVM_MESSAGE_RECEIVED, parseAbiItem(
  'event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected)',
)] as const;
const FEE_OFFSET = 148 + 164;

type EvmMint = Extract<CctpPreparedMint, { family: 'evm' }>;
type StellarMint = Extract<CctpPreparedMint, { family: 'stellar' }>;
type EvmLog = { address: string; data: Hex; topics: readonly Hex[] };

function bodyHex(message: Hex): Hex {
  return `0x${message.slice(2 + 148 * 2)}`;
}

export function verifiesEvmMint(expected: EvmMint, logs: readonly EvmLog[]): boolean {
  const feeBytes = expected.message.slice(2 + FEE_OFFSET * 2, 2 + (FEE_OFFSET + 32) * 2);
  if (!/^[0-9a-f]{64}$/i.test(feeBytes)) return false;
  const attestedFee = BigInt(`0x${feeBytes}`);
  let receiveCount = 0;
  let mintCount = 0;
  for (const log of logs) {
    const address = log.address.toLowerCase();
    const [topic, ...rest] = log.topics;
    if (!topic || address !== expected.messageTransmitter.toLowerCase() && address !== expected.tokenMessenger.toLowerCase()) continue;
    try {
      const event = decodeEventLog({ abi: cctpEvents, data: log.data, topics: [topic, ...rest] });
      if (event.eventName === 'MessageReceived' && address === expected.messageTransmitter.toLowerCase()) {
        const { nonce, sourceDomain, sender, finalityThresholdExecuted, messageBody } = event.args;
        if (nonce === expected.nonce && sourceDomain === expected.sourceDomain && sender === expected.expectedSender &&
            finalityThresholdExecuted >= STANDARD_FINALITY && messageBody === bodyHex(expected.message)) receiveCount++;
      } else if (event.eventName === 'MintAndWithdraw' && address === expected.tokenMessenger.toLowerCase()) {
        const { mintRecipient, mintToken, amount, feeCollected } = event.args;
        if (mintRecipient.toLowerCase() === expected.expectedRecipient.toLowerCase() &&
            mintToken.toLowerCase() === expected.token.toLowerCase() &&
            amount.toString() === expected.expectedAmountUnits && feeCollected === attestedFee) mintCount++;
      }
    } catch {
      // The official contracts can emit unrelated events in the same receipt.
    }
  }
  return receiveCount === 1 && mintCount === 1;
}

function stellarEvent(event: xdr.ContractEvent, contract: string, name: string): boolean {
  const [topic] = event.body.value.topics;
  return event.type.name === 'contract' && !!event.contractId && StrKey.encodeContract(event.contractId.value) === contract &&
    topic?.type === 'scvSymbol' && topic.value === name;
}

function stellarAddress(value?: xdr.ScVal): string | undefined {
  return value?.type === 'scvAddress' ? Address.fromScVal(value).toString() : undefined;
}

function stellarBytes(value?: xdr.ScVal): Hex | undefined {
  return value?.type === 'scvBytes' ? asHex(value.value.value) : undefined;
}

function stellarReceived(expected: StellarMint, event: xdr.ContractEvent): boolean {
  if (!stellarEvent(event, expected.messageTransmitter, 'message_received')) return false;
  const { topics, data } = event.body.value;
  const [_, caller, nonce, finality] = topics;
  if (topics.length !== 4 || stellarAddress(caller) !== expected.contract || stellarBytes(nonce) !== expected.nonce ||
      finality?.type !== 'scvU32' || finality.value < STANDARD_FINALITY || data.type !== 'scvMap') return false;
  const fields = new Map(data.value?.flatMap(({ key, val }) => key.type === 'scvSymbol' ? [[key.value, val]] : []));
  const source = fields.get('source_domain');
  return source?.type === 'scvU32' && source.value === expected.sourceDomain &&
    stellarBytes(fields.get('sender')) === expected.expectedSender && stellarBytes(fields.get('message_body')) === bodyHex(expected.message);
}

function stellarTransferred(expected: StellarMint, event: xdr.ContractEvent): boolean {
  if (!stellarEvent(event, expected.token, 'transfer')) return false;
  const { topics, data } = event.body.value;
  const [_, from, to, asset] = topics;
  return topics.length === 4 && stellarAddress(from) === expected.contract && stellarAddress(to) === expected.expectedRecipient &&
    asset?.type === 'scvString' && asset.value === `USDC:${USDC_ISSUER}` &&
    data.type === 'scvI128' && String(scValToNative(data)) === expected.expectedAmountUnits;
}

export function verifiesStellarMint(expected: StellarMint, events: readonly xdr.ContractEvent[]): boolean {
  try {
    return events.filter(event => stellarReceived(expected, event)).length === 1 &&
      events.filter(event => stellarTransferred(expected, event)).length === 1;
  } catch {
    return false;
  }
}
