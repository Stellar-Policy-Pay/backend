import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
  type AuthenticationResponseJSON, type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { convertCOSEtoPKCS } from '@simplewebauthn/server/helpers';
import { z } from 'zod';
import { opaqueId, SESSION_MS } from './auth.js';
import { AppError, hashText, parse, secret } from './domain.js';
import type { PasskeyChain } from './stellar-port.js';
import { PASSKEY_VERIFIER, PASSKEY_WASM_HASH } from './stellar-sponsor.js';
import { assertStorageCapacity, prune, sponsorBusy, type AtomicStore, type PasskeyChallenge, type PasskeyRecord } from './store.js';

const CHALLENGE_MS = 5 * 60_000;
const DEPLOYMENT_RETRY_MS = 30_000;
const modes = z.enum(['register', 'login']);
const credentialId = z.string().regex(/^[A-Za-z0-9_-]{10,1400}$/);
const proofSchema = z.strictObject({
  id: opaqueId,
  response: z.looseObject({ id: credentialId, rawId: credentialId, type: z.literal('public-key'),
    response: z.record(z.string(), z.unknown()), clientExtensionResults: z.record(z.string(), z.unknown()) }),
});
const invalidProof = () => new AppError('INVALID_PASSKEY', 'The passkey response did not match this sign-in.', 401);
const expiredChallenge = () => new AppError('CHALLENGE_EXPIRED', 'This passkey challenge expired or was already used.', 401);

function publicIdentity(record: PasskeyRecord) {
  return { address: record.address, credentialId: record.id, publicKey: record.p256 };
}

export class Passkeys {
  readonly config;
  constructor(private readonly store: AtomicStore, private readonly origin: string, private readonly chain: PasskeyChain,
    private readonly now = Date.now, private readonly report: (reference: string, code: string) => void = () => {}) {
    this.config = {
      rpId: new URL(origin).hostname, rpName: 'Stellar Policy Pay',
      walletWasmHash: PASSKEY_WASM_HASH, webauthnVerifierAddress: PASSKEY_VERIFIER, deployerAddress: chain.deployerAddress,
    };
  }

  async options(input: unknown) {
    const { mode } = parse(z.strictObject({ mode: modes }), input);
    const id = secret();
    const common = { rpID: this.config.rpId };
    const options = mode === 'register' ? await generateRegistrationOptions({
      ...common, rpName: this.config.rpName, userName: `Stellar Policy Pay ${id.slice(0, 8)}`,
      userID: Uint8Array.from(Buffer.from(id, 'base64url')), supportedAlgorithmIDs: [-7],
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    }) : await generateAuthenticationOptions({ ...common, userVerification: 'required' });
    const now = this.now();
    await this.store.update(state => {
      const current = prune(state, now);
      const next = { ...current, passkeyChallenges: [...(current.passkeyChallenges ?? []),
        { id, mode, challenge: options.challenge, expiresAt: now + CHALLENGE_MS }] };
      assertStorageCapacity(next);
      return next;
    });
    return { id, options };
  }

  async identity(address: string) {
    const passkey = (await this.store.read()).passkeys?.find(record => record.ready && record.address === address);
    return passkey ? publicIdentity(passkey) : { address };
  }

  async verify(input: unknown) {
    const { id, response } = parse(proofSchema, input);
    const state = await this.store.read();
    const challenge = state.passkeyChallenges?.find(item => item.id === id && item.expiresAt > this.now());
    if (!challenge) throw expiredChallenge();
    const prior = state.passkeys?.find(passkey => passkey.id === response.id);
    const verified = challenge.mode === 'register'
      ? await this.register(challenge, response as unknown as RegistrationResponseJSON, prior)
      : await this.authenticate(challenge, response as unknown as AuthenticationResponseJSON, prior);
    const saved = await this.store.update(state => {
      const current = prune(state, this.now());
      if (!current.passkeyChallenges?.some(item => item.id === id)) throw expiredChallenge();
      const known = current.passkeys?.find(passkey => passkey.id === verified.id);
      if (challenge.mode === 'register' ? known !== undefined || current.passkeys?.some(item => item.address === verified.address)
        : known?.counter !== prior?.counter) throw invalidProof();
      const passkey = challenge.mode === 'register' ? verified : { ...known!, counter: verified.counter };
      const next = {
        ...current, passkeyChallenges: current.passkeyChallenges.filter(item => item.id !== id),
        passkeys: [...(current.passkeys ?? []).filter(item => item.id !== verified.id), passkey],
      };
      assertStorageCapacity(next);
      return next;
    });
    const durable = saved.passkeys!.find(item => item.id === verified.id)!;
    const passkey = await this.advance(durable).catch(error => {
      if (error instanceof AppError && error.code === 'ACCOUNT_VERIFICATION_FAILED') throw error;
      this.report('passkey', 'ACCOUNT_DEPLOYMENT_PENDING');
      return durable;
    });
    if (passkey.verificationFailed) throw new AppError('ACCOUNT_VERIFICATION_FAILED', 'Stellar could not verify this passkey account deployment.', 503);
    if (!passkey.ready) return { ...publicIdentity(passkey), status: 'pending' as const };
    const token = secret();
    await this.store.update(state => {
      const now = this.now();
      const current = prune(state, now);
      const next = { ...current, sessions: [...current.sessions, { address: passkey.address, digest: hashText(token), expiresAt: now + SESSION_MS }] };
      assertStorageCapacity(next);
      return next;
    });
    return { ...publicIdentity(passkey), status: 'ready' as const, token };
  }

  private expectations(challenge: PasskeyChallenge) {
    return { expectedChallenge: challenge.challenge, expectedOrigin: this.origin, expectedRPID: this.config.rpId,
      requireUserVerification: true };
  }

  private async register(challenge: PasskeyChallenge, response: RegistrationResponseJSON, prior?: PasskeyRecord): Promise<PasskeyRecord> {
    if (prior) throw invalidProof();
    try {
      const verification = await verifyRegistrationResponse({ response, ...this.expectations(challenge), supportedAlgorithmIDs: [-7] });
      if (!verification.verified || !verification.registrationInfo) throw invalidProof();
      const credential = verification.registrationInfo.credential;
      if (credential.id !== response.id) throw invalidProof();
      const p256 = convertCOSEtoPKCS(credential.publicKey);
      if (p256.length !== 65 || p256[0] !== 4) throw invalidProof();
      return {
        id: credential.id, address: this.chain.accountAddress(credential.id), counter: credential.counter,
        publicKey: Buffer.from(credential.publicKey).toString('base64url'),
        p256: Buffer.from(p256).toString('hex'),
      };
    } catch { throw invalidProof(); }
  }

  private async authenticate(challenge: PasskeyChallenge, response: AuthenticationResponseJSON, passkey?: PasskeyRecord) {
    if (!passkey) throw invalidProof();
    try {
      const result = await verifyAuthenticationResponse({ response, ...this.expectations(challenge), credential: {
        id: passkey.id, publicKey: Uint8Array.from(Buffer.from(passkey.publicKey, 'base64url')), counter: passkey.counter,
      } });
      if (!result.verified) throw invalidProof();
      return { ...passkey, counter: result.authenticationInfo.newCounter };
    } catch { throw invalidProof(); }
  }

  private async advance(passkey: PasskeyRecord): Promise<PasskeyRecord> {
    if (passkey.ready || passkey.verificationFailed) return passkey;
    const saved = passkey.deployment ? passkey : await this.prepare(passkey);
    if (!saved.deployment || saved.ready) return saved;
    const journal = saved.deployment;
    const status = await this.chain.inspectOwner(journal);
    if (status === 'missing') {
      try { await this.chain.send(journal); }
      catch { this.report('passkey', 'STELLAR_BROADCAST_PENDING'); }
      return saved;
    }
    if (status === 'verification_failed') this.report('passkey', 'ACCOUNT_VERIFICATION_FAILED');
    const state = await this.store.update(state => ({
      ...state, passkeys: (state.passkeys ?? []).map(item => item.id === saved.id && item.deployment?.hash === journal.hash
        ? { ...item, ready: status === 'confirmed', verificationFailed: status === 'verification_failed', deployment: undefined,
          retryAt: status === 'failed' ? this.now() + DEPLOYMENT_RETRY_MS : undefined }
        : item),
    }));
    return state.passkeys!.find(item => item.id === saved.id)!;
  }

  private async prepare(passkey: PasskeyRecord) {
    const initial = await this.store.read();
    if (sponsorBusy(initial)) return passkey;
    const revision = initial.sponsorRevision ?? 0;
    const { address, journal } = await this.chain.prepareAccount(passkey.id, Buffer.from(passkey.p256, 'hex'));
    if (address !== passkey.address)
      throw new AppError('ACCOUNT_VERIFICATION_FAILED', 'Stellar returned a different passkey account address.', 503);
    const saved = await this.store.update(state => {
      const current = state.passkeys?.find(item => item.id === passkey.id);
      if (!current || current.ready || current.verificationFailed || sponsorBusy(state) || (state.sponsorRevision ?? 0) !== revision)
        return state;
      const next = { ...state, sponsorRevision: revision + 1, passkeys: state.passkeys!.map(item =>
        item.id === current.id ? { ...item, deployment: journal, retryAt: undefined } : item) };
      assertStorageCapacity(next);
      return next;
    });
    return saved.passkeys!.find(item => item.id === passkey.id)!;
  }

  async runPending() {
    const records = (await this.store.read()).passkeys?.filter(item => !item.ready && !item.verificationFailed);
    const pending = records?.find(item => item.deployment) ??
      records?.toSorted((a, b) => (a.retryAt ?? 0) - (b.retryAt ?? 0))[0];
    if (!pending || (pending.retryAt ?? 0) > this.now()) return;
    try { await this.advance(pending); }
    catch (error) {
      const retryAt = this.now() + DEPLOYMENT_RETRY_MS;
      await this.store.update(state => ({
        ...state, passkeys: state.passkeys?.map(item => item.id === pending.id && !item.ready && !item.verificationFailed &&
          item.retryAt === pending.retryAt && item.deployment?.hash === pending.deployment?.hash ? { ...item, retryAt } : item),
      }));
      throw error;
    }
  }
}
