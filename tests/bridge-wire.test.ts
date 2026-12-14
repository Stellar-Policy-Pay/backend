import { Address, nativeToScVal, StrKey, xdr } from '@stellar/stellar-sdk';
import { decodeFunctionData, encodeAbiParameters, encodeEventTopics, parseAbi, parseAbiParameters, type Hex } from 'viem';
import { describe, expect, it } from 'vitest';
import {
  CCTP_REGISTRY_VERSION, CCTP_TESTNET_ROUTES, STELLAR_CCTP_DOMAIN,
  createIrisClient, getCctpRoute, normalizeDestinationRecipient,
  prepareDeposit, prepareDestinationMint, prepareStellarWithdrawalOperation, prepareWithdrawal, resolveSourceBurn,
  validateAttestation, verifiesEvmMint, verifiesStellarMint, type CctpIntent, type CctpIrisMessage,
} from '../src/bridge/index.js';
import { normalizeTransactionHash } from '../src/bridge/wire.js';

const vault = StrKey.encodeContract(Buffer.alloc(32, 7));
const source = '0x1234567890123456789012345678901234567890';
const transferId = `0x${'a9'.repeat(32)}` as const;
const hash = `0x${'12'.repeat(32)}` as const;
const attestation = `0x${'33'.repeat(65)}` as const;
const forwarder = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
const intentInput = { sourceDomain: 6, sourceAddress: source, vaultAddress: vault, amountUnits: '1250000', maxFeeUnits: '0', transferId };

function record(intent: CctpIntent, fee = 0n): CctpIrisMessage {
  const hookData = Buffer.from(intent.hookData.slice(2), 'hex');
  const wire = Buffer.alloc(376 + hookData.length);
  wire.writeUInt32BE(1, 0);
  wire.writeUInt32BE(intent.sourceDomain, 4);
  wire.writeUInt32BE(intent.destinationDomain, 8);
  wire.fill(0x42, 12, 44);
  for (const [offset, hex] of [
    [44, intent.sender], [76, intent.recipient], [108, intent.destinationCaller],
    [152, intent.burnToken], [184, intent.mintRecipient], [248, intent.messageSender],
  ] as const) Buffer.from(hex.slice(2), 'hex').copy(wire, offset);
  wire.writeUInt32BE(2000, 140);
  wire.writeUInt32BE(2000, 144);
  wire.writeUInt32BE(1, 148);
  wire.writeBigUInt64BE(BigInt(intent.amountUnits), 240);
  wire.writeBigUInt64BE(BigInt(intent.maxFeeUnits), 304);
  wire.writeBigUInt64BE(fee, 336);
  hookData.copy(wire, 376);
  return { status: 'complete', cctpVersion: 2, message: `0x${wire.toString('hex')}`, attestation };
}

describe('Testnet CCTP registry and transfer intent', () => {
  it('lists all Circle USDC V2 Testnet partners and records the Sui Iris gate', () => {
    expect(CCTP_REGISTRY_VERSION).toBe(1);
    expect(CCTP_TESTNET_ROUTES).toHaveLength(30);
    expect(new Set(CCTP_TESTNET_ROUTES.map(route => route.domain)).size).toBe(30);
    expect(CCTP_TESTNET_ROUTES.filter(route => route.family === 'evm')).toHaveLength(25);
    expect(getCctpRoute(4)).toBeUndefined();
    expect(getCctpRoute(17)).toBeUndefined();
    expect(getCctpRoute(8)?.availability).toBe('iris_unavailable');
    expect(getCctpRoute(6)).toMatchObject({ family: 'evm', chainId: 84532 });
  });

  it('builds an exact EVM approval and Circle burn with a typed vault hook and transfer ID', () => {
    const result = prepareDeposit(intentInput);
    expect(result.family).toBe('evm');
    if (result.family !== 'evm') throw new Error('expected EVM');
    const abi = parseAbi([
      'function approve(address spender, uint256 value) returns (bool)',
      'function depositForBurnWithHook(uint256 amount, uint32 destinationDomain, bytes32 mintRecipient, address burnToken, bytes32 destinationCaller, uint256 maxFee, uint32 minFinalityThreshold, bytes hookData)',
    ]);
    const fwd = `0x${Buffer.from(StrKey.decodeContract(forwarder)).toString('hex')}`;
    expect(decodeFunctionData({ abi, data: result.approval.data }).args).toEqual([result.burn.to, 1_250_000n]);
    expect(decodeFunctionData({ abi, data: result.burn.data }).args).toEqual([
      1_250_000n, STELLAR_CCTP_DOMAIN, fwd, result.approval.to, fwd, 0n, 2000, result.intent.hookData,
    ]);
    const hook = Buffer.from(result.intent.hookData.slice(2), 'hex');
    expect(hook.subarray(0, 28)).toEqual(Buffer.alloc(28));
    expect(hook.readUInt32BE(28)).toBe(vault.length);
    expect(hook.subarray(32, 32 + vault.length).toString('ascii')).toBe(vault);
    expect(hook.subarray(32 + vault.length).toString('hex')).toBe(transferId.slice(2));
  });

  it('normalizes fixed recipients and encodes the outbound amount in Stellar units', () => {
    const recipient = normalizeDestinationRecipient(26, source);
    expect(recipient.bytes32).toBe(`0x${'00'.repeat(12)}${source.slice(2)}`);
    const prepared = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 26, recipient: source, amountUnits: '8', maxFeeUnits: '1' });
    expect(prepared.amountStellarUnits).toBe('80');
    expect(prepared.maxFeeStellarUnits).toBe('10');
    expect(prepared.intent.messageSender).toBe(`0x${'07'.repeat(32)}`);
    expect(prepared.intent.destinationCaller).toBe(`0x${'00'.repeat(32)}`);
    const operation = prepareStellarWithdrawalOperation(prepared, transferId, 1_800_000_000).body;
    if (operation.type !== 'invokeHostFunction' || operation.value.hostFunction.type !== 'hostFunctionTypeInvokeContract')
      throw new Error('expected Soroban call');
    expect(operation.value.hostFunction.value.functionName.toString()).toBe('bridge_withdraw');
    expect(operation.value.hostFunction.value.args).toHaveLength(6);
    expect(() => prepareStellarWithdrawalOperation(prepared, '0x11', 0)).toThrow(/expiry/);
  });

  it('rejects unsupported networks, non-canonical units and invalid destination addresses', () => {
    expect(() => prepareDeposit({ ...intentInput, sourceDomain: 4 })).toThrow(/domain/i);
    expect(() => prepareDeposit({ ...intentInput, sourceDomain: 27 })).toThrow(/source/i);
    expect(() => prepareDeposit({ ...intentInput, amountUnits: '1.7' })).toThrow(/units/i);
    expect(() => prepareDeposit({ ...intentInput, maxFeeUnits: '1250000' })).toThrow(/fee/i);
    expect(() => prepareDeposit({ ...intentInput, vaultAddress: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 7)) })).toThrow(/vault/i);
    expect(() => normalizeDestinationRecipient(25, `0x${'ff'.repeat(32)}`)).toThrow(/address/i);
  });

  it('accepts Starknet transaction hashes across the full felt range', () => {
    const hash: Hex = `0x${((1n << 251n) + 1n).toString(16).padStart(64, '0')}`;
    expect(normalizeTransactionHash('starknet', hash)).toBe(hash);
    expect(() => normalizeDestinationRecipient(25, hash)).toThrow(/address/i);
  });

  it('prepares wallet calls for every EVM route and native calldata for the non-EVM families', () => {
    for (const route of CCTP_TESTNET_ROUTES.filter(route => route.family === 'evm')) {
      expect(prepareDeposit({ ...intentInput, sourceDomain: route.domain }).family).toBe('evm');
    }
    const solana = prepareDeposit({ ...intentInput, sourceDomain: 5, sourceAddress: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU' });
    expect(solana.family).toBe('solana');
    if (solana.family !== 'solana') throw new Error('expected Solana');
    const data = Buffer.from(solana.burn.data.slice(2), 'hex');
    expect(data.subarray(0, 8).toString('hex')).toBe('6ff53e83cc6cdf9b');
    expect(data.readBigUInt64LE(8)).toBe(1_250_000n);
    expect(data.readUInt32LE(16)).toBe(27);
    expect(data.subarray(20, 52)).toEqual(data.subarray(52, 84));
    expect(data.readUInt32LE(96)).toBe(data.length - 100);

    const aptos = prepareDeposit({ ...intentInput, sourceDomain: 9, sourceAddress: '0x123' });
    expect(aptos.family).toBe('aptos');
    if (aptos.family !== 'aptos') throw new Error('expected Aptos');
    expect(aptos.burn.bytecode.startsWith('0xa11ceb0b')).toBe(true);
    expect(aptos.burn.functionArguments[7]).toEqual({ type: 'vector_u8', value: aptos.intent.hookData });

    const starknet = prepareDeposit({ ...intentInput, sourceDomain: 25, sourceAddress: '0x123' });
    expect(starknet.family).toBe('starknet');
    if (starknet.family !== 'starknet') throw new Error('expected Starknet');
    const args = starknet.burn.calldata;
    expect(starknet.burn.entrypoint).toBe('deposit_for_burn_with_hook');
    expect(BigInt(args[3]!) + (BigInt(args[4]!) << 128n)).toBe(BigInt(starknet.intent.mintRecipient));
    expect(args.slice(3, 5)).toEqual(args.slice(6, 8));

    const sui = prepareDeposit({ ...intentInput, sourceDomain: 8, sourceAddress: '0x123' });
    expect(sui.family).toBe('sui');
    expect(sui.intent.burnToken).not.toBe(getCctpRoute(8)?.usdc.split('::')[0]);
  });
});

function contractEvent(contract: string, topics: xdr.ScVal[], data: xdr.ScVal) {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(), contractId: new xdr.ContractId(StrKey.decodeContract(contract)), type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
  });
}

const scMap = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.entries(fields).map(([key, val]) =>
  new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
const scBytes = (hex: Hex) => xdr.ScVal.scvBytes(Buffer.from(hex.slice(2), 'hex'));

describe('destination receipt binding', () => {
  it('requires Stellar transmitter evidence and the exact official USDC vault transfer', () => {
    const { intent } = prepareDeposit(intentInput);
    const mint = prepareDestinationMint(validateAttestation(intent, record(intent)));
    if (mint.family !== 'stellar') throw new Error('expected Stellar');
    const receive = contractEvent(mint.messageTransmitter, [xdr.ScVal.scvSymbol('message_received'),
      new Address(forwarder).toScVal(), scBytes(mint.nonce), xdr.ScVal.scvU32(2000)], scMap({
      source_domain: xdr.ScVal.scvU32(mint.sourceDomain), sender: scBytes(mint.expectedSender),
      message_body: scBytes(`0x${mint.message.slice(2 + 148 * 2)}`),
    }));
    const transfer = contractEvent(mint.token, [xdr.ScVal.scvSymbol('transfer'), new Address(forwarder).toScVal(),
      new Address(vault).toScVal(), xdr.ScVal.scvString('USDC:GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5')],
    nativeToScVal(12_500_000n, { type: 'i128' }));
    expect(verifiesStellarMint(mint, [receive, transfer])).toBe(true);
    expect(verifiesStellarMint(mint, [receive])).toBe(false);
    expect(verifiesStellarMint({ ...mint, expectedAmountUnits: '12' }, [receive, transfer])).toBe(false);
  });

  it('requires the V2 nonce event and exact CCTP mint event on EVM', () => {
    const { intent } = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 6, recipient: source, amountUnits: '1250000', maxFeeUnits: '1' });
    const mint = prepareDestinationMint(validateAttestation(intent, record(intent, 1n)));
    if (mint.family !== 'evm') throw new Error('expected EVM');
    const abi = parseAbi([
      'event MessageReceived(address indexed caller, uint32 sourceDomain, bytes32 indexed nonce, bytes32 sender, uint32 indexed finalityThresholdExecuted, bytes messageBody)',
      'event MintAndWithdraw(address indexed mintRecipient, uint256 amount, address indexed mintToken, uint256 feeCollected)',
    ]);
    const receive = {
      address: mint.messageTransmitter as Hex,
      topics: encodeEventTopics({ abi, eventName: 'MessageReceived', args: { caller: source, nonce: mint.nonce, finalityThresholdExecuted: 2000 } }) as [Hex, ...Hex[]],
      data: encodeAbiParameters(parseAbiParameters('uint32, bytes32, bytes'), [mint.sourceDomain, mint.expectedSender, `0x${mint.message.slice(2 + 148 * 2)}`]),
    };
    const payout = {
      address: mint.tokenMessenger as Hex,
      topics: encodeEventTopics({ abi, eventName: 'MintAndWithdraw', args: { mintRecipient: source, mintToken: mint.token as Hex } }) as [Hex, ...Hex[]],
      data: encodeAbiParameters(parseAbiParameters('uint256, uint256'), [1_249_999n, 1n]),
    };
    expect(verifiesEvmMint(mint, [receive, payout])).toBe(true);
    expect(verifiesEvmMint(mint, [receive, { ...payout, address: source }])).toBe(false);
    expect(verifiesEvmMint(mint, [receive, { ...payout,
      data: encodeAbiParameters(parseAbiParameters('uint256, uint256'), [1_249_999n, 0n]) }])).toBe(false);
    expect(verifiesEvmMint({ ...mint, nonce: transferId }, [receive, payout])).toBe(false);
  });
});

describe('Iris attestation and destination mint', () => {
  it('verifies raw bytes without decoded fields and prepares the public Stellar mint', () => {
    const { intent } = prepareDeposit(intentInput);
    const verified = validateAttestation(intent, record(intent));
    expect(verified.nonce).toBe(`0x${'42'.repeat(32)}`);
    expect(verified.netAmountUnits).toBe('1250000');
    const mint = prepareDestinationMint(verified);
    expect(mint).toMatchObject({ family: 'stellar', contract: forwarder, method: 'mint_and_forward', expectedRecipient: vault, expectedAmountUnits: '12500000' });
    if (mint.family !== 'stellar') throw new Error('expected Stellar');
    const body = mint.operation.body;
    if (body.type !== 'invokeHostFunction' || body.value.hostFunction.type !== 'hostFunctionTypeInvokeContract')
      throw new Error('expected a contract invocation');
    expect(body.value.hostFunction.value.contractAddress).toEqual(new Address(forwarder).toScAddress());
  });

  it('rejects a changed tag, amount, sender, hook recipient, or executed fee', () => {
    const { intent } = prepareDeposit(intentInput);
    for (const changed of [
      prepareDeposit({ ...intentInput, transferId: `0x${'a8'.repeat(32)}` }).intent,
      prepareDeposit({ ...intentInput, amountUnits: '1250001' }).intent,
      prepareDeposit({ ...intentInput, sourceAddress: '0x2234567890123456789012345678901234567890' }).intent,
      prepareDeposit({ ...intentInput, vaultAddress: StrKey.encodeContract(Buffer.alloc(32, 8)) }).intent,
    ]) expect(() => validateAttestation(intent, record(changed))).toThrow(/intent/i);
    expect(() => validateAttestation(intent, record(intent, 1n))).toThrow(/fee/i);
  });

  it('raises fractional basis-point fees to whole units and resolves one matching burn only', async () => {
    const { intent } = prepareDeposit(intentInput);
    const seen: string[] = [];
    const iris = createIrisClient({ fetch: async input => {
      seen.push(String(input));
      if (String(input).includes('/fees/')) return Response.json([{ finalityThreshold: 1000, minimumFee: 20 }, { finalityThreshold: 2000, minimumFee: 1.3 }]);
      return Response.json({ messages: [record(intent), record({ ...intent, amountUnits: '1250001' })] });
    } });
    expect(await iris.quoteStandard(6, 27, '10001')).toMatchObject({ amountUnits: '10001', maxFeeUnits: '2', finalityThreshold: 2000 });
    expect(await resolveSourceBurn(iris, intent, hash)).toMatchObject({ status: 'attested', attestation: { nonce: `0x${'42'.repeat(32)}` } });
    expect(seen).toEqual([
      'https://iris-api-sandbox.circle.com/v2/burn/USDC/fees/6/27',
      `https://iris-api-sandbox.circle.com/v2/messages/6?transactionHash=${hash}`,
    ]);
  });

  it('preserves a positive Circle fee quoted with sub-nanobasis-point precision', async () => {
    const iris = createIrisClient({ fetch: async () => Response.json([{ finalityThreshold: 2000, minimumFee: 1e-9 }]) });
    await expect(iris.quoteStandard(6, 27, '1000000')).resolves.toMatchObject({ maxFeeUnits: '1', netAmountUnits: '999999' });
  });

  it('keeps pending attestations recoverable and rejects mismatched evidence', async () => {
    const { intent } = prepareDeposit(intentInput);
    let status = 404;
    let messages: CctpIrisMessage[] = [];
    const iris = createIrisClient({ fetch: async () => Response.json({ messages }, { status }) });
    await expect(resolveSourceBurn(iris, intent, hash)).resolves.toEqual({ status: 'pending' });
    status = 200;
    messages = [{ status: 'pending_confirmations' }];
    await expect(resolveSourceBurn(iris, intent, hash)).resolves.toEqual({ status: 'pending' });
    messages = [record({ ...intent, amountUnits: '1' })];
    await expect(resolveSourceBurn(iris, intent, hash)).rejects.toMatchObject({ code: 'CCTP_BURN_MISMATCH' });
    status = 400;
    await expect(iris.quoteStandard(8, 27, '1000')).rejects.toMatchObject({ code: 'CCTP_ROUTE_UNAVAILABLE' });
    status = 429;
    await expect(iris.getMessages(6, hash)).rejects.toMatchObject({ code: 'CCTP_IRIS_UNAVAILABLE' });
  });

  it('prepares pinned Aptos and Starknet mint arguments from the exact attestation bytes', () => {
    const aptos = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 9, recipient: '0x42', amountUnits: '1', maxFeeUnits: '0' }).intent;
    const verified = validateAttestation(aptos, record(aptos));
    const mint = prepareDestinationMint(verified);
    if (mint.family !== 'aptos') throw new Error('expected Aptos');
    expect(mint.mint.bytecode.startsWith('0xa11ceb0b')).toBe(true);
    expect(mint.mint.functionArguments).toEqual([{ type: 'vector_u8', value: verified.message }, { type: 'vector_u8', value: attestation }]);
    const starknet = prepareWithdrawal({ sourceAddress: vault, destinationDomain: 25, recipient: '0x42', amountUnits: '1', maxFeeUnits: '0' }).intent;
    const starknetMint = prepareDestinationMint(validateAttestation(starknet, record(starknet)));
    expect(starknetMint).toMatchObject({ family: 'starknet', mint: { entrypoint: 'receive_message' } });
  });
});
