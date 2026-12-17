import { Address, nativeToScVal, scValToNative, StrKey, xdr } from '@stellar/stellar-sdk';
import { MAX_UNITS, USDC_CONTRACT, USDC_ISSUER, type CrossChainDestination, type OnChainPolicy, type Payment, type VaultSnapshot } from './domain.js';

export const address = (value: string) => new Address(value).toScVal();
export const i128 = (units: string) => nativeToScVal(BigInt(units), { type: 'i128' });
export const bytes32 = (value: string) => xdr.ScVal.scvBytes(Buffer.from(value.slice(2), 'hex'));

export function policyScVal(policy: OnChainPolicy) {
  const fields = {
    ...(policy.dailyUnits ? { daily_budget: i128(policy.dailyUnits) } : {}),
    mandate_hash: bytes32(policy.mandateHash),
    per_payment_limit: i128(policy.perPaymentUnits),
    recipients: xdr.ScVal.scvVec(policy.recipients.map(address)),
    total_budget: i128(policy.lifetimeUnits),
    valid_until: xdr.ScVal.scvU64(BigInt(policy.validUntil)),
    weekly_budget: i128(policy.weeklyUnits),
  };
  // Soroban contracttype structs encode fields as a map of ordered symbols.
  return xdr.ScVal.scvMap(Object.entries(fields).map(([name, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(name), val })));
}

export function bridgeDestinationsScVal(
  destinations: readonly (CrossChainDestination | { domain: number; bytes32?: string; recipient?: string })[] = [],
) {
  return xdr.ScVal.scvVec(destinations.map(destination => {
    const recipient = 'bytes32' in destination && destination.bytes32
      ? destination.bytes32
      : 'recipient' in destination
        ? destination.recipient
        : undefined;
    if (!recipient) throw new Error('Bridge destination is missing a bytes32 recipient.');
    return xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('domain'), val: xdr.ScVal.scvU32(destination.domain) }),
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('recipient'), val: bytes32(recipient) }),
    ]);
  }));
}

function readScMap(value: xdr.ScVal) {
  if (value.type !== 'scvMap' || !value.value) throw new Error('Invalid Soroban map.');
  const entries = value.value.map(({ key, val }) => {
    if (key.type !== 'scvSymbol') throw new Error('Invalid Soroban map key.');
    return [key.value, val] as const;
  });
  const fields = new Map(entries);
  if (fields.size !== entries.length) throw new Error('Duplicate Soroban map keys.');
  const get = (key: string): xdr.ScVal => {
    const field = fields.get(key);
    if (!field) throw new Error('Missing Soroban map field.');
    return field;
  };
  return Object.assign(get, { has: (key: string) => fields.has(key) });
}

function readAddress(value: xdr.ScVal): string {
  const parsed = Address.fromScVal(value).toString();
  if (!StrKey.isValidEd25519PublicKey(parsed) && !StrKey.isValidContract(parsed)) throw new Error('Unsupported Soroban address.');
  return parsed;
}

function readBytes32(value: xdr.ScVal): string {
  if (value.type !== 'scvBytes' || value.value.value.length !== 32) throw new Error('Invalid Soroban digest.');
  return '0x' + Buffer.from(value.value.value).toString('hex');
}

function readU32(value: xdr.ScVal): number {
  if (value.type !== 'scvU32') throw new Error('Invalid Soroban u32.');
  return value.value;
}

function readU64(value: xdr.ScVal): number {
  if (value.type !== 'scvU64' || value.value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Invalid Soroban u64.');
  return Number(value.value);
}

function readAmount(value: xdr.ScVal, limit?: bigint): string {
  if (value.type !== 'scvI128') throw new Error('Invalid Soroban amount.');
  const units: bigint = scValToNative(value);
  if (units < 0n || (limit !== undefined && units > limit)) throw new Error('Invalid Soroban amount.');
  return units.toString();
}

function readBool(value: xdr.ScVal): boolean {
  if (value.type !== 'scvBool') throw new Error('Invalid Soroban boolean.');
  return value.value;
}

function readBridgeDestinations(value: xdr.ScVal) {
  if (value.type !== 'scvVec' || !value.value) throw new Error('Invalid Soroban bridge destination list.');
  return value.value.map(entry => {
    const field = readScMap(entry);
    return { domain: readU32(field('domain')), recipient: readBytes32(field('recipient')) };
  });
}

export function decodeSnapshot(value: xdr.ScVal): VaultSnapshot {
  const field = readScMap(value);
  const policyField = readScMap(field('policy'));
  const recipients = policyField('recipients');
  if (recipients.type !== 'scvVec' || !recipients.value) throw new Error('Invalid Soroban recipient list.');
  const policy: OnChainPolicy = {
    mandateHash: readBytes32(policyField('mandate_hash')),
    perPaymentUnits: readAmount(policyField('per_payment_limit'), MAX_UNITS),
    ...(policyField.has('daily_budget') ? { dailyUnits: readAmount(policyField('daily_budget'), MAX_UNITS) } : {}),
    weeklyUnits: readAmount(policyField('weekly_budget'), MAX_UNITS),
    lifetimeUnits: readAmount(policyField('total_budget'), MAX_UNITS),
    validUntil: readU64(policyField('valid_until')),
    recipients: recipients.value.map(readAddress),
  };
  return {
    owner: readAddress(field('owner')), executor: readAddress(field('executor')), token: readAddress(field('token')), policy,
    policyVersion: readU32(field('policy_version')), active: readBool(field('active')), paused: readBool(field('paused')),
    ...(policy.dailyUnits ? { day: readU64(field('day')), dailySpent: readAmount(field('daily_spent')) } : {}),
    week: readU64(field('week')), weeklySpent: readAmount(field('weekly_spent')), totalSpent: readAmount(field('total_spent')),
    balance: readAmount(field('balance')),
    ...(field.has('bridge_destinations') ? { bridgeDestinations: readBridgeDestinations(field('bridge_destinations')) } : {}),
  };
}

function eventMatches(event: xdr.ContractEvent, contract: string, eventName: string) {
  const first = event.body.value.topics[0];
  return event.type.name === 'contract' && !!event.contractId && StrKey.encodeContract(event.contractId.value) === contract &&
    first?.type === 'scvSymbol' && first.value === eventName;
}

export function verifiesX402Transfer(events: readonly xdr.ContractEvent[], payment: Pick<Payment, 'vaultId' | 'recipient' | 'amountUnits'>): boolean {
  try {
    const transfers = events.filter(event => eventMatches(event, USDC_CONTRACT, 'transfer') &&
      event.body.value.topics[1]?.type === 'scvAddress' && readAddress(event.body.value.topics[1]) === payment.vaultId);
    const [transfer] = transfers;
    if (transfers.length !== 1 || !transfer || transfer.body.value.topics.length !== 4) return false;
    const [,, destination, asset] = transfer.body.value.topics;
    return !!destination && readAddress(destination) === payment.recipient && asset?.type === 'scvString' &&
      asset.value === `USDC:${USDC_ISSUER}` && readAmount(transfer.body.value.data) === payment.amountUnits;
  } catch { return false; }
}

// Receipt binding adapted from the AgentPay Aevum settlement adapter (MIT).
export function verifiesPayout(events: readonly xdr.ContractEvent[], payment: Payment): boolean {
  try {
    const payouts = events.filter(event => eventMatches(event, payment.vaultId, 'paid'));
    const transfers = events.filter(event => {
      if (!eventMatches(event, USDC_CONTRACT, 'transfer')) return false;
      const from = event.body.value.topics[1];
      return from?.type === 'scvAddress' && readAddress(from) === payment.vaultId;
    });
    const [payout] = payouts;
    const [transfer] = transfers;
    if (!payout || !transfer || payouts.length !== 1 || transfers.length !== 1) return false;
    const [_, id] = payout.body.value.topics;
    const [__, ___, destination, asset] = transfer.body.value.topics;
    if (payout.body.value.topics.length !== 2 || !id || readBytes32(id) !== payment.id ||
        transfer.body.value.topics.length !== 4 || !destination || readAddress(destination) !== payment.recipient ||
        asset?.type !== 'scvString' || asset.value !== `USDC:${USDC_ISSUER}`) return false;

    const field = readScMap(payout.body.value.data);
    return readU32(field('policy_version')) === payment.policyVersion && readAddress(field('recipient')) === payment.recipient &&
      readAmount(field('amount')) === payment.amountUnits && readAmount(transfer.body.value.data) === payment.amountUnits &&
      readBytes32(field('request_hash')) === payment.requestHash && readBytes32(field('decision_ref')) === payment.genlayerHash;
  } catch { return false; }
}

export function verifiesBridgePayout(events: readonly xdr.ContractEvent[], payment: Payment): boolean {
  try {
    const payouts = events.filter(event => eventMatches(event, payment.vaultId, 'bridge_paid'));
    const [payout] = payouts;
    if (!payout || payouts.length !== 1) return false;
    const [_, id] = payout.body.value.topics;
    if (payout.body.value.topics.length !== 2 || !id || readBytes32(id) !== payment.id) return false;
    const field = readScMap(payout.body.value.data);
    return readU32(field('policy_version')) === payment.policyVersion &&
      readU32(field('destination_domain')) === payment.destinationDomain &&
      readBytes32(field('mint_recipient')) === payment.mintRecipient &&
      readAmount(field('amount')) === payment.amountUnits &&
      readAmount(field('max_fee')) === payment.maxFeeUnits &&
      readBytes32(field('request_hash')) === payment.requestHash &&
      readBytes32(field('decision_ref')) === payment.genlayerHash;
  } catch { return false; }
}
