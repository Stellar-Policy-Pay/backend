import { Address, hash, xdr } from '@stellar/stellar-sdk';
import { AppError } from './domain.js';

export const PASSKEY_WASM_HASH = 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1';
export const PASSKEY_VERIFIER = 'CC7EKIHQP3TN4CARQDND6CEOY2UXLWWC2X5GHTD5NLAT7BG5GPZIOM3F';

export function passkeyConstructor(credentialId: string, publicKey: Uint8Array) {
  const credential = Buffer.from(credentialId, 'base64url');
  const externalSigner = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol('External'),
    new Address(PASSKEY_VERIFIER).toScVal(),
    xdr.ScVal.scvBytes(Buffer.concat([publicKey, credential])),
  ]);
  return { salt: hash(credential), args: [xdr.ScVal.scvVec([externalSigner]), xdr.ScVal.scvMap([])] };
}

function addressCredentials(entry: xdr.SorobanAuthorizationEntry): xdr.SorobanAddressCredentials {
  const credentials = entry.credentials;
  if (credentials.type === 'sorobanCredentialsAddress' || credentials.type === 'sorobanCredentialsAddressV2') return credentials.value;
  throw new AppError('INVALID_OWNER_AUTH', 'Use the prepared passkey authorization entry.');
}

export function preparedOwnerEntry(entries: readonly xdr.SorobanAuthorizationEntry[], owner: string, expiry: number) {
  const [entry] = entries;
  if (entries.length !== 1 || !entry) throw new AppError('INVALID_OWNER_AUTH', 'This action must require one owner authorization.', 409);
  const credentials = addressCredentials(entry);
  if (Address.fromScAddress(credentials.address).toString() !== owner)
    throw new AppError('INVALID_OWNER_AUTH', 'The Stellar simulation returned a different signer.', 409);
  const value = new xdr.SorobanAddressCredentials({ address: credentials.address, nonce: credentials.nonce,
    signatureExpirationLedger: expiry, signature: xdr.ScVal.scvVoid() });
  return new xdr.SorobanAuthorizationEntry({
    credentials: entry.credentials.type === 'sorobanCredentialsAddressV2'
      ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(value)
      : xdr.SorobanCredentials.sorobanCredentialsAddress(value),
    rootInvocation: entry.rootInvocation,
  });
}

export function verifyOwnerEntry(owner: string, prepared: string, signed: string) {
  let actual: xdr.SorobanAuthorizationEntry;
  try { actual = xdr.SorobanAuthorizationEntry.fromXdr(signed, 'base64'); }
  catch { throw new AppError('INVALID_OWNER_AUTH', 'Provide a valid signed Soroban authorization entry.'); }
  const reference = xdr.SorobanAuthorizationEntry.fromXdr(prepared, 'base64');
  const actualCredentials = addressCredentials(actual);
  const expected = addressCredentials(reference);
  const signature = actualCredentials.signature;
  if (actual.credentials.type !== reference.credentials.type || actualCredentials.nonce !== expected.nonce ||
      actualCredentials.signatureExpirationLedger !== expected.signatureExpirationLedger ||
      Address.fromScAddress(actualCredentials.address).toString() !== owner ||
      signature.type === 'scvVoid' || (signature.type === 'scvVec' && !signature.value?.length) ||
      !Buffer.from(actual.rootInvocation.toXdr()).equals(reference.rootInvocation.toXdr()))
    throw new AppError('SIGNED_XDR_CHANGED', 'The authorization differs from the prepared owner action.', 409);
  return actual;
}
