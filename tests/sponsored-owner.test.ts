import { Address, StrKey, xdr } from '@stellar/stellar-sdk';
import { expect, test } from 'vitest';
import { preparedOwnerEntry, verifyOwnerEntry } from '../src/stellar-sponsor.js';
import { OwnerOperations } from '../src/owner.js';
import { MemoryStore } from '../src/store.js';
import type { OwnerChain } from '../src/stellar-port.js';
import type { StellarJournal } from '../src/domain.js';

const owner = StrKey.encodeContract(Buffer.alloc(32, 1));
const vault = new Address(StrKey.encodeContract(Buffer.alloc(32, 2))).toScAddress();

function entry(method: string, nonce = 7n, expiry = 0, signed = false) {
  return new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(new xdr.SorobanAddressCredentials({
      address: new Address(owner).toScAddress(), nonce, signatureExpirationLedger: expiry,
      signature: signed ? xdr.ScVal.scvBytes(Buffer.alloc(64, 2)) : xdr.ScVal.scvVoid(),
    })),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({
        contractAddress: vault, functionName: method, args: [],
      })), subInvocations: [],
    }),
  });
}

test('sponsor accepts only the address authorization prepared for this owner operation', () => {
  const prepared = preparedOwnerEntry([entry('withdraw')], owner, 620);
  const signed = entry('withdraw', 7n, 620, true).toXdr('base64');
  expect(verifyOwnerEntry(owner, prepared.toXdr('base64'), signed).toXdr('base64')).toBe(signed);
  for (const changed of [entry('pause', 7n, 620, true), entry('withdraw', 8n, 620, true), entry('withdraw', 7n, 621, true), entry('withdraw', 7n, 620)]) {
    expect(() => verifyOwnerEntry(owner, prepared.toXdr('base64'), changed.toXdr('base64'))).toThrow();
  }
  expect(() => preparedOwnerEntry([entry('withdraw'), entry('pause')], owner, 620)).toThrow();
});

test('overlapping confirmations broadcast only the authoritative sponsored envelope', async () => {
  const id = 'x'.repeat(43);
  const vaultId = StrKey.encodeContract(Buffer.alloc(32, 2));
  const preparation = { xdr: 'prepared-envelope', hash: 'prepared-hash', vaultId, maxTime: 400, preparedLedger: 1, authEntry: 'prepared-auth' };
  const store = new MemoryStore({ operations: [{ id, owner, intent: { type: 'withdraw', vaultId, amountUnits: '1000' },
    preparation, createdAt: 1000, status: 'prepared' }] });
  const sent: string[] = [];
  let prepares = 0;
  let release!: () => void;
  const staged = new Promise<void>(resolve => { release = resolve; });
  const chain = {
    async signSponsoredOwner(): Promise<StellarJournal> {
      const hash = 'candidate-' + ++prepares;
      if (prepares === 2) release();
      await staged;
      return { hash, signedXdr: hash, maxTime: 400, preparedLedger: 1 };
    },
    async send(journal: StellarJournal) { sent.push(journal.hash); },
  } as unknown as OwnerChain;
  const operations = new OwnerOperations(store, chain, () => 1000);
  await Promise.all([operations.confirm(owner, { id, signedAuthEntry: 'same-authorization' }),
    operations.confirm(owner, { id, signedAuthEntry: 'same-authorization' })]);
  const persisted = (await store.read()).operations[0]?.journal?.hash;
  expect(sent.length).toBeGreaterThan(0);
  expect([...new Set(sent)]).toEqual([persisted]);
});

test('an owner confirmation rebuilds its envelope when another sponsored action completes during signing', async () => {
  const vaultId = StrKey.encodeContract(Buffer.alloc(32, 2));
  const otherOwner = StrKey.encodeContract(Buffer.alloc(32, 3));
  const firstId = 'a'.repeat(43);
  const secondId = 'b'.repeat(43);
  const preparation = { xdr: 'prepared-envelope', hash: 'prepared-hash', vaultId, maxTime: 400, preparedLedger: 1, authEntry: 'prepared-auth' };
  const store = new MemoryStore({ operations: [{ id: firstId, owner }, { id: secondId, owner: otherOwner }].map(op => ({
    ...op, intent: { type: 'withdraw', vaultId, amountUnits: '1000' },
    preparation, createdAt: 1000, status: 'prepared',
  })) });
  const sent: string[] = [];
  let sequence = 1;
  let startFirst!: () => void;
  let finishFirst!: () => void;
  const firstStarted = new Promise<void>(resolve => { startFirst = resolve; });
  const firstCanFinish = new Promise<void>(resolve => { finishFirst = resolve; });
  const chain = {
    async signSponsoredOwner(signer: string): Promise<StellarJournal> {
      const current = sequence;
      if (signer === owner && current === 1) {
        startFirst();
        await firstCanFinish;
      }
      const hash = (signer === owner ? 'first-' : 'second-') + current;
      return { hash, signedXdr: hash, maxTime: 400, preparedLedger: 1 };
    },
    async send(journal: StellarJournal) { sent.push(journal.hash); sequence++; },
    async inspectOwner() { return 'confirmed'; },
  } as unknown as OwnerChain;
  const operations = new OwnerOperations(store, chain, () => 1000);
  const firstProof = { id: firstId, signedAuthEntry: 'first-authorization' };
  const secondProof = { id: secondId, signedAuthEntry: 'second-authorization' };
  const first = operations.confirm(owner, firstProof);
  await firstStarted;
  try {
    await operations.confirm(otherOwner, secondProof);
    await expect(operations.confirm(otherOwner, secondProof)).resolves.toMatchObject({ status: 'confirmed' });
  } finally {
    finishFirst();
  }
  await expect(first).rejects.toMatchObject({ code: 'SPONSOR_BUSY' });
  expect(sent).toEqual(['second-1']);
  await expect(operations.confirm(owner, firstProof)).resolves.toMatchObject({ status: 'pending' });
  expect(sent).toEqual(['second-1', 'first-2']);
});
