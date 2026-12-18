import { Account, Address, Asset, Keypair, nativeToScVal, Networks, Operation, rpc, SorobanDataBuilder, Transaction, TransactionBuilder, xdr } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { parsePolicy, USDC_CONTRACT, USDC_ISSUER, type Payment } from '../src/domain.js';
import { createStellar, verifiesPayout } from '../src/stellar.js';
import { decodeSnapshot } from '../src/stellar-xdr.js';
import type { OwnerIntent } from '../src/stellar-port.js';

const owner = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 4));
const executor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 8));
const vault = Address.contract(Buffer.alloc(32, 5)).toString();
const address = (input: string) => new Address(input).toScVal();
const digest = (byte: number) => '0x' + Buffer.alloc(32, byte).toString('hex');
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hex.slice(2), 'hex'));
const map = (fields: Record<string, xdr.ScVal>) => xdr.ScVal.scvMap(Object.entries(fields).sort(([a], [b]) => a < b ? -1 : 1)
  .map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));

const payment: Payment = {
  id: digest(10), vaultId: vault, recipient: owner.publicKey(), amountUnits: '71200000', service: 'Data', purpose: 'Read report',
  policyVersion: 2, mandateHash: digest(11), requestHash: digest(12), genlayerHash: digest(13),
  inputHash: digest(14), idempotencyKey: digest(15), createdAt: 1800000000 * 1000, expiresAt: 1800000600 * 1000, status: 'executing',
};

function event(contract: string, topics: xdr.ScVal[], data: xdr.ScVal) {
  return new xdr.ContractEvent({
    ext: xdr.ExtensionPoint.v0(), contractId: new xdr.ContractId(new Address(contract).toBuffer()), type: xdr.ContractEventType.contract,
    body: xdr.ContractEventBody.v0(new xdr.ContractEventV0({ topics, data })),
  });
}

function paid() {
  const fields = {
    amount: nativeToScVal(71200000n, { type: 'i128' }), decision_ref: bytes(payment.genlayerHash!), recipient: address(payment.recipient),
    policy_version: xdr.ScVal.scvU32(2), request_hash: bytes(payment.requestHash),
  };
  return event(vault, [xdr.ScVal.scvSymbol('paid'), bytes(payment.id)], map(fields));
}

function transfer(amount = 71200000n, token = USDC_CONTRACT) {
  return event(token, [xdr.ScVal.scvSymbol('transfer'), address(vault), address(payment.recipient), xdr.ScVal.scvString(`USDC:${USDC_ISSUER}`)],
    nativeToScVal(amount, { type: 'i128' }));
}

test('the Circle asset ID and receipt bind both the exact vault payout and USDC transfer', () => {
  expect(new Asset('USDC', USDC_ISSUER).contractId(Networks.TESTNET)).toBe(USDC_CONTRACT);
  const payout = paid();
  expect(verifiesPayout([transfer(), payout], payment)).toBe(true);
  expect(verifiesPayout([payout], payment)).toBe(false);
  expect(verifiesPayout([transfer(71199999n), payout], payment)).toBe(false);
  expect(verifiesPayout([transfer(71200000n, vault), payout], payment)).toBe(false);
  expect(verifiesPayout([transfer(), payout, transfer()], payment)).toBe(false);
  expect(verifiesPayout([transfer(), payout], { ...payment, requestHash: digest(16) })).toBe(false);
  expect(verifiesPayout([transfer(), payout], { ...payment, genlayerHash: digest(17) })).toBe(false);
});

test('V3 snapshot decoding keeps an empty bridge destination list distinct from a legacy snapshot', () => {
  const v3Policy = parsePolicy({ mandate: 'Purchase market reports.', perPayment: '10', daily: '10', weekly: '20', lifetime: '30',
    validUntil: new Date(now() + 60 * 60 * 1000).toISOString(), recipients: [owner.publicKey()] }, now());
  const amount = (units: bigint) => nativeToScVal(units, { type: 'i128' });
  const decoded = decodeSnapshot(map({
    owner: address(owner.publicKey()), executor: address(executor.publicKey()), token: address(USDC_CONTRACT),
    policy: map({ mandate_hash: bytes(v3Policy.mandateHash), per_payment_limit: amount(100000000n), daily_budget: amount(100000000n),
      weekly_budget: amount(200000000n), total_budget: amount(300000000n), valid_until: xdr.ScVal.scvU64(BigInt(v3Policy.validUntil)),
      recipients: xdr.ScVal.scvVec([address(owner.publicKey())]) }),
    policy_version: xdr.ScVal.scvU32(1), active: xdr.ScVal.scvBool(true), paused: xdr.ScVal.scvBool(false),
    day: xdr.ScVal.scvU64(2976n), daily_spent: amount(0n), week: xdr.ScVal.scvU64(2976n), weekly_spent: amount(0n),
    total_spent: amount(0n), balance: amount(1500020n), bridge_destinations: xdr.ScVal.scvVec([]),
  }));
  expect(decoded.bridgeDestinations).toEqual([]);
});

test('owner signing accepts only the prepared Stellar transaction signed by the authenticated owner', () => {
  const stellar = createStellar({ rpcUrl: 'https://testnet.example', executorSecret: executor.secret(), wasmHash: 'f'.repeat(64) });
  const template = (sequence: string) => new TransactionBuilder(new Account(owner.publicKey(), sequence), { fee: '100', networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.bumpSequence({ bumpTo: '12345678' })).setTimebounds(0, 1800000010).build();
  const original = template('6');
  const expected = { hash: Buffer.from(original.hash()).toString('hex'), xdr: original.toXDR(), preparedLedger: 44, maxTime: 1800000010, vaultId: vault };
  const signed = new Transaction(expected.xdr, Networks.TESTNET);
  signed.sign(owner);
  expect(stellar.validateOwnerSignature(owner.publicKey(), expected, signed.toXDR())).toMatchObject({ hash: expected.hash, signedXdr: signed.toXDR() });
  expect(() => stellar.validateOwnerSignature(owner.publicKey(), expected, expected.xdr)).toThrow(/owner wallet/i);
  const otherSigner = new Transaction(expected.xdr, Networks.TESTNET);
  otherSigner.sign(executor);
  expect(() => stellar.validateOwnerSignature(owner.publicKey(), expected, otherSigner.toXDR())).toThrow(/owner wallet/i);
  const different = template('7');
  different.sign(owner);
  expect(() => stellar.validateOwnerSignature(owner.publicKey(), expected, different.toXDR())).toThrow(/prepared transaction/i);
});

const now = () => 1_800_000_000_000;
const options = { rpcUrl: 'https://private.example/token', executorSecret: executor.secret(), wasmHash: 'f'.repeat(64), now };
const policy = parsePolicy({ mandate: 'Purchase market reports.', perPayment: '10', weekly: '20', lifetime: '30',
  validUntil: new Date(now() + 60 * 60 * 1000).toISOString(), recipients: [owner.publicKey()] }, now());

function snapshotScVal() {
  const amount = (units: bigint) => nativeToScVal(units, { type: 'i128' });
  return map({ owner: address(owner.publicKey()), executor: address(executor.publicKey()), token: address(USDC_CONTRACT),
    policy: map({ mandate_hash: bytes(policy.mandateHash), per_payment_limit: amount(100000000n), weekly_budget: amount(200000000n),
      total_budget: amount(300000000n), valid_until: xdr.ScVal.scvU64(BigInt(policy.validUntil)), recipients: xdr.ScVal.scvVec([address(owner.publicKey())]) }),
    policy_version: xdr.ScVal.scvU32(2), active: xdr.ScVal.scvBool(true), paused: xdr.ScVal.scvBool(false), week: xdr.ScVal.scvU64(2976n),
    weekly_spent: amount(150n), total_spent: amount(54000n), balance: amount(1500020n),
  });
}

function rpcFixture(settings: Parameters<typeof createStellar>[0] = options, authAddress?: string) {
  let acceptedTx: Transaction | undefined;
  let ledgerEnd = now() / 1000;
  let oldestLedger = 300;
  let stage: rpc.Api.GetTransactionStatus = rpc.Api.GetTransactionStatus.NOT_FOUND;
  let events = [paid(), transfer()];
  let alreadyPaid = false;
  let simulationError = false;
  let legacyMeta = false;
  let passphrase: string = Networks.TESTNET;
  const simulated: Transaction[] = [];
  const client = {
    async getNetwork() { return { passphrase, protocolVersion: '26' }; },
    async getAccount(source: string) { return new Account(source, '15'); },
    async simulateTransaction(tx: Transaction, _resources?: unknown, mode?: rpc.Api.SimulationAuthMode): Promise<rpc.Api.SimulateTransactionResponse> {
      simulated.push(tx);
      const operation = tx.operations[0];
      const invoke = operation?.type === 'invokeHostFunction' && operation.func.type === 'hostFunctionTypeInvokeContract' ? operation.func.value : undefined;
      const response = { id: 'test', latestLedger: 400, events: [], _parsed: true };
      if (simulationError) return { ...response, error: 'simulation error' };
      const fn = invoke?.functionName.toString();
      const retval = fn === 'snapshot' ? snapshotScVal() : fn === 'is_paid' ? xdr.ScVal.scvBool(alreadyPaid) : xdr.ScVal.scvVoid();
      const authorized = operation?.type === 'invokeHostFunction' && operation.func.type === 'hostFunctionTypeCreateContractV2'
        ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(operation.func.value)
        : invoke ? xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invoke) : undefined;
      const auth = mode === 'record' && authAddress && authorized ? [new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
          address: new Address(authAddress).toScAddress(), nonce: 47n, signatureExpirationLedger: 0, signature: xdr.ScVal.scvVoid(),
        })),
        rootInvocation: new xdr.SorobanAuthorizedInvocation({ function: authorized, subInvocations: [] }),
      })] : [];
      return { ...response, transactionData: new SorobanDataBuilder().setResourceFee(1000), minResourceFee: '1000', result: { auth, retval } };
    },
    async sendTransaction(tx: Transaction): Promise<rpc.Api.SendTransactionResponse> {
      acceptedTx = tx;
      return { status: 'PENDING', hash: Buffer.from(tx.hash()).toString('hex'), latestLedger: 400, latestLedgerCloseTime: ledgerEnd };
    },
    async getTransaction(txHash: string): Promise<rpc.Api.GetTransactionResponse> {
      const latestLedgerCloseTime = String(ledgerEnd) as unknown as number;
      const range = { txHash, latestLedger: 501, latestLedgerCloseTime, oldestLedger, oldestLedgerCloseTime: ledgerEnd - 500 };
      if (stage === rpc.Api.GetTransactionStatus.NOT_FOUND || !acceptedTx) return { ...range, status: rpc.Api.GetTransactionStatus.NOT_FOUND };
      const meta = new xdr.SorobanTransactionMeta({ ext: xdr.SorobanTransactionMetaExt.v0(), events, returnValue: xdr.ScVal.scvVoid(), diagnosticEvents: [] });
      const resultMetaXdr = legacyMeta
        ? xdr.TransactionMeta.v3(new xdr.TransactionMetaV3({ ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], operations: [], txChangesAfter: [], sorobanMeta: meta }))
        : xdr.TransactionMeta.v4(new xdr.TransactionMetaV4({ ext: xdr.ExtensionPoint.v0(), txChangesBefore: [], txChangesAfter: [], sorobanMeta: null, events: [], diagnosticEvents: [],
          operations: [new xdr.OperationMetaV2({ ext: xdr.ExtensionPoint.v0(), events, changes: [] })] }));
      const result = stage === rpc.Api.GetTransactionStatus.FAILED ? xdr.TransactionResultResult.txFailed([]) : xdr.TransactionResultResult.txSuccess([]);
      return { ...range, status: stage, feeBump: false, ledger: 401, applicationOrder: 1, createdAt: ledgerEnd,
        envelopeXdr: acceptedTx.toEnvelope(), resultMetaXdr, events: { contractEventsXdr: [], transactionEventsXdr: [] },
        resultXdr: new xdr.TransactionResult({ feeCharged: 100n, result, ext: xdr.TransactionResultExt.v0() }) };
    },
  };
  return {
    stellar: createStellar(settings, client), simulated,
    setReceipt: (status: rpc.Api.GetTransactionStatus, nextEvents = events) => { stage = status; events = nextEvents; },
    setLedger: (closeTime: number, start: number, paid: boolean) => { ledgerEnd = closeTime; oldestLedger = start; alreadyPaid = paid; },
    setPassphrase: (value: string) => { passphrase = value; },
    useLegacyMeta: () => { legacyMeta = true; },
    failSimulation: () => { simulationError = true; },
  };
}

test('reads Soroban snapshots and prepares owner-only Soroban setup and account transactions', async () => {
  const f = rpcFixture();
  expect(f.stellar.config.rpcUrl).toBe('https://soroban-testnet.stellar.org');
  const { mandate: _mandate, ...onChainPolicy } = policy;
  expect(await f.stellar.snapshot(vault)).toMatchObject({ owner: owner.publicKey(), executor: executor.publicKey(), token: USDC_CONTRACT, policyVersion: 2,
    policy: onChainPolicy, balance: '1500020', weeklySpent: '150', totalSpent: '54000', active: true, paused: false });
  const setup = await f.stellar.prepareOwner(owner.publicKey(), { type: 'setup', name: 'Market agent', policy });
  const unsigned = new Transaction(setup.xdr, Networks.TESTNET);
  expect(unsigned.source).toBe(owner.publicKey());
  expect(unsigned.signatures).toHaveLength(0);
  const operation = unsigned.operations[0];
  if (operation?.type !== 'invokeHostFunction' || operation.func.type !== 'hostFunctionTypeCreateContractV2') throw new Error('Expected a contract constructor.');
  const args = operation.func.value.constructorArgs;
  expect(args).toHaveLength(4);
  expect(args.slice(0, 3).map(arg => arg.toXdr('base64'))).toEqual([owner.publicKey(), executor.publicKey(), USDC_CONTRACT].map(id => address(id).toXdr('base64')));
  unsigned.sign(owner);
  const journal = f.stellar.validateOwnerSignature(owner.publicKey(), setup, unsigned.toXDR());
  await f.stellar.send(journal);
  f.setReceipt(rpc.Api.GetTransactionStatus.SUCCESS);
  expect(await f.stellar.inspectOwner(journal)).toBe('confirmed');

  const actions: OwnerIntent[] = [
    { type: 'fund', vaultId: vault, amountUnits: '100' }, { type: 'withdraw', vaultId: vault, amountUnits: '100' },
    { type: 'configure', vaultId: vault, policy, expectedVersion: 2 }, { type: 'pause', vaultId: vault, expectedVersion: 2 }, { type: 'revoke', vaultId: vault, expectedVersion: 2 },
    { type: 'rotate_executor', vaultId: vault, executor: owner.publicKey(), expectedVersion: 2 },
  ];
  for (const action of actions) if (action.type !== 'setup') {
    const prepared = await f.stellar.prepareOwner(owner.publicKey(), action);
    const tx = new Transaction(prepared.xdr, Networks.TESTNET);
    const method = action.type === 'fund' ? 'transfer' : action.type;
    const invocation = tx.operations[0];
    if (invocation?.type !== 'invokeHostFunction' || invocation.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('Expected a contract invocation.');
    expect(invocation.func.value.functionName.toString()).toBe(method);
    if ('expectedVersion' in action) expect(invocation.func.value.args[0]?.toXdr('base64')).toBe(xdr.ScVal.scvU32(2).toXdr('base64'));
  }
});

const sponsor = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 17));
const fullOrbit = { ...options, sponsorSecret: sponsor.secret(), vaultV2WasmHash: 'd'.repeat(64) };

test('prepares v2 vaults and keeps the sponsor signature distinct from the owner proof', async () => {
  const account = Address.contract(Buffer.alloc(32, 21)).toString();
  const f = rpcFixture(fullOrbit, account);
  const prepared = await f.stellar.prepareOwner(account, { type: 'setup', name: 'Wallet user', policy: { ...policy, dailyUnits: '150000000' } });
  const template = new Transaction(prepared.xdr, Networks.TESTNET);
  expect(template.source).toBe(sponsor.publicKey());
  expect(template.signatures).toHaveLength(0);
  const [create] = template.operations;
  if (create?.type !== 'invokeHostFunction' || create.func.type !== 'hostFunctionTypeCreateContractV2') throw new Error('Expected v2 deployment.');
  expect(create.func.value.constructorArgs).toHaveLength(5);
  const challenge = xdr.SorobanAuthorizationEntry.fromXdr(prepared.authEntry!, 'base64');
  if (challenge.credentials.type !== 'sorobanCredentialsAddress') throw new Error('Expected owner authorization.');
  const signature = xdr.ScVal.scvBytes(Buffer.alloc(64, 18));
  const signed = new xdr.SorobanAuthorizationEntry({ rootInvocation: challenge.rootInvocation,
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: challenge.credentials.value.address, nonce: challenge.credentials.value.nonce,
      signatureExpirationLedger: challenge.credentials.value.signatureExpirationLedger, signature,
    })) });
  const journal = await f.stellar.signSponsoredOwner!(account, prepared, signed.toXdr('base64'));
  const result = new Transaction(journal.signedXdr, Networks.TESTNET);
  expect(result.source).toBe(sponsor.publicKey());
  expect(sponsor.verify(result.hash(), result.signatures[0]!.signature.value)).toBe(true);
  const [signedOperation] = result.operations;
  expect(signedOperation?.type === 'invokeHostFunction' && signedOperation.auth?.[0]?.toXdr('base64')).toBe(signed.toXdr('base64'));
  expect((await f.stellar.passkeyChain!.prepareAccount('ab'.repeat(24), Buffer.of(4, ...Buffer.alloc(64, 6))))).toMatchObject({
    address: f.stellar.passkeyChain!.accountAddress('ab'.repeat(24)),
  });
});

test('sponsored x402 proof authorizes only the native SAC transfer and reconciles its exact receipt', async () => {
  const f = rpcFixture(fullOrbit, vault);
  const checkout = {
    resource: { url: 'https://data.example/research' },
    requirements: { scheme: 'exact', network: 'stellar:testnet', asset: USDC_CONTRACT, payTo: payment.recipient, amount: payment.amountUnits,
      maxTimeoutSeconds: 120, extra: { areFeesSponsored: true } },
  } as const;
  const approved: Payment = { ...payment, decision: 'approved', checkout };
  const proof = await f.stellar.prepareX402!(approved);
  const tx = new Transaction(proof.transaction, Networks.TESTNET);
  expect(tx.signatures).toHaveLength(0);
  expect(proof).toMatchObject({ validUntil: 1800000120, preparedLedger: 400 });
  const [op] = tx.operations;
  if (op?.type !== 'invokeHostFunction' || op.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('Expected official USDC transfer.');
  expect(op.func.value.functionName.toString()).toBe('transfer');
  expect(Address.fromScAddress(op.func.value.contractAddress).toString()).toBe(USDC_CONTRACT);
  expect(op.auth?.[0]?.toXdr('base64')).toBe(proof.authEntry);
  tx.sign(executor);
  const transactionHash = Buffer.from(tx.hash()).toString('hex');
  await f.stellar.send({ hash: transactionHash, signedXdr: tx.toXDR(), maxTime: proof.validUntil, preparedLedger: 400 });
  f.setReceipt(rpc.Api.GetTransactionStatus.SUCCESS, [transfer()]);
  f.setLedger(proof.validUntil, 300, true);
  expect(await f.stellar.inspectX402!({ ...approved, x402Authorization: proof }, transactionHash)).toBe('settled');
  expect(await f.stellar.inspectX402!({ ...approved, x402Authorization: { ...proof, authEntry: 'unrelated' } }, transactionHash))
    .toBe('verification_failed');
  f.failSimulation();
  expect(await f.stellar.inspectX402!({ ...approved, x402Authorization: proof }, transactionHash)).toBe('settled');
});

test('payout recovery checks the prepared envelope, RPC history window and on-chain replay marker', async () => {
  const f = rpcFixture();
  const approved = { ...payment, decision: 'approved' as const };
  const journal = await f.stellar.preparePayment(approved);
  const tx = new Transaction(journal.signedXdr, Networks.TESTNET);
  expect(tx.source).toBe(executor.publicKey());
  expect(tx.timeBounds?.maxTime).toBe('1800000120');
  const invocation = tx.operations[0];
  if (invocation?.type !== 'invokeHostFunction' || invocation.func.type !== 'hostFunctionTypeInvokeContract') throw new Error('Expected a contract invocation.');
  expect(invocation.func.value.functionName.toString()).toBe('pay');
  const args = [bytes(payment.id), xdr.ScVal.scvU32(2), address(payment.recipient),
    nativeToScVal(71200000n, { type: 'i128' }), xdr.ScVal.scvU64(1800000600n), bytes(payment.requestHash), bytes(payment.genlayerHash!)];
  expect(invocation.func.value.args.map(arg => arg.toXdr('base64'))).toEqual(args.map(arg => arg.toXdr('base64')));
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('missing');
  await f.stellar.send(journal);
  f.setReceipt(rpc.Api.GetTransactionStatus.FAILED);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('failed');
  f.setReceipt(rpc.Api.GetTransactionStatus.SUCCESS);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('settled');
  f.useLegacyMeta();
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('settled');
  f.setReceipt(rpc.Api.GetTransactionStatus.SUCCESS, [paid()]);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('verification_failed');
  f.setReceipt(rpc.Api.GetTransactionStatus.NOT_FOUND);
  f.setLedger(journal.maxTime + 1, 350, false);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('failed');
  f.setLedger(journal.maxTime + 1, 350, true);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('verification_failed');
  f.setLedger(journal.maxTime + 1, 402, false);
  expect(await f.stellar.inspectPayment(approved, journal)).toBe('verification_failed');
  f.setLedger(0, 300, false);
  await expect(f.stellar.inspectPayment(approved, journal)).rejects.toMatchObject({ code: 'STELLAR_HISTORY_UNAVAILABLE' });
});

test('preflight rejects the wrong Stellar network, failed simulations and expired or unapproved payouts', async () => {
  const f = rpcFixture();
  f.setPassphrase(Networks.PUBLIC);
  await expect(f.stellar.snapshot(vault)).rejects.toThrow(/must use the testnet/i);
  f.setPassphrase(Networks.TESTNET);
  f.failSimulation();
  await expect(f.stellar.snapshot(vault)).rejects.toMatchObject({ code: 'STELLAR_READ_UNAVAILABLE' });
  await expect(f.stellar.preparePayment(payment)).rejects.toMatchObject({ code: 'APPROVAL_MISSING' });
  await expect(f.stellar.preparePayment({ ...payment, decision: 'approved', expiresAt: now() })).rejects.toMatchObject({ code: 'REQUEST_EXPIRED' });
  await expect(f.stellar.preparePayment({ ...payment, decision: 'approved' })).rejects.toMatchObject({ code: 'STELLAR_SIMULATION_FAILED' });
});
