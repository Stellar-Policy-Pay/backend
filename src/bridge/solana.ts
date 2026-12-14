import type { CctpMintHandler } from './mint.js';
import { requireCctpRoute } from './registry.js';
import { CctpError, type CctpMintSubmission, type CctpPreparedMint, type CctpSolanaBurn } from './types.js';
import { decodeBase58, normalizeTransactionHash } from './wire.js';

export const SOLANA_TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const ASSOCIATED_TOKEN_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL';
const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const DEVNET_GENESIS_PREFIX = 'EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SOLANA_DOMAIN = 5;

export type SolanaAddressDeriver = (programAddress: string, seeds: readonly Uint8Array[]) => Promise<string>;

interface SolanaAccountMeta {
  address: string;
  role: 0 | 1 | 2 | 3;
}

export interface CctpSolanaInstruction {
  programAddress: string;
  accounts: readonly SolanaAccountMeta[];
  data: Uint8Array;
}

const seed = (name: string) => Buffer.from(name, 'utf8');
const address = (value: string) => decodeBase58(value, 32);
const account = (value: string, role: SolanaAccountMeta['role'] = 0): SolanaAccountMeta => ({ address: value, role });

export function deriveSolanaUsdcTokenAccount(owner: string, mint: string, derive: SolanaAddressDeriver): Promise<string> {
  return derive(ASSOCIATED_TOKEN_PROGRAM, [address(owner), address(SOLANA_TOKEN_PROGRAM), address(mint)]);
}

interface SolanaBurnContext {
  feePayer: string;
  eventAccount: string;
  derive: SolanaAddressDeriver;
}

// Account order per Circle's DepositForBurnContext and its Anchor event CPI accounts.
export async function buildSolanaBurnInstruction(burn: CctpSolanaBurn, context: SolanaBurnContext): Promise<CctpSolanaInstruction> {
  const { owner, programAddress, messageTransmitter, usdcMint, destinationDomain } = burn;
  const { feePayer, eventAccount, derive } = context;
  address(feePayer);
  address(eventAccount);
  const token = address(usdcMint);
  const [ata, authority, denylist, transmitter, messenger, remote, minter, local, messengerEvent, transmitterEvent] = await Promise.all([
    deriveSolanaUsdcTokenAccount(owner, usdcMint, derive),
    derive(programAddress, [seed('sender_authority')]),
    derive(programAddress, [seed('denylist_account'), address(owner)]),
    derive(messageTransmitter, [seed('message_transmitter')]),
    derive(programAddress, [seed('token_messenger')]),
    derive(programAddress, [seed('remote_token_messenger'), seed(String(destinationDomain))]),
    derive(programAddress, [seed('token_minter')]),
    derive(programAddress, [seed('local_token'), token]),
    derive(programAddress, [seed('__event_authority')]),
    derive(messageTransmitter, [seed('__event_authority')]),
  ]);
  return { programAddress, data: Buffer.from(burn.data.slice(2), 'hex'), accounts: [
    account(owner, 2), account(feePayer, 3), account(authority), account(ata, 1), account(denylist), account(transmitter, 1),
    account(messenger), account(remote), account(minter), account(local, 1), account(usdcMint, 1), account(eventAccount, 3),
    account(messageTransmitter), account(programAddress), account(SOLANA_TOKEN_PROGRAM), account(SYSTEM_PROGRAM),
    account(messengerEvent), account(programAddress), account(transmitterEvent), account(messageTransmitter),
  ] };
}

interface SolanaMintContext {
  feePayer: string;
  feeRecipient: string;
  destinationTokenMint: string;
  derive: SolanaAddressDeriver;
}

// The relayer reads the current fee recipient and the recipient token account from Devnet before building this call.
export async function buildSolanaMintInstruction(mint: Extract<CctpPreparedMint, { family: 'solana' }>, context: SolanaMintContext): Promise<CctpSolanaInstruction> {
  if (context.destinationTokenMint !== mint.token)
    throw new CctpError('CCTP_INVALID_SOLANA_TOKEN_ACCOUNT', 'The destination account must already hold the official Solana Devnet USDC asset type.');
  const { feePayer, feeRecipient, derive } = context;
  const { programAddress, tokenMessenger, token, expectedRecipient, sourceDomain, nonce } = mint;
  address(feePayer);
  address(expectedRecipient);
  const mintBytes = address(token);
  const domain = seed(String(sourceDomain));
  const rawMessage = Buffer.from(mint.message.slice(2), 'hex');
  const [authority, transmitter, usedNonce, transmitterEvent, messenger, remote, minter, local, pair, feeAta, custody, messengerEvent] = await Promise.all([
    derive(programAddress, [seed('message_transmitter_authority'), address(tokenMessenger)]),
    derive(programAddress, [seed('message_transmitter')]),
    derive(programAddress, [seed('used_nonce'), Buffer.from(nonce.slice(2), 'hex')]),
    derive(programAddress, [seed('__event_authority')]),
    derive(tokenMessenger, [seed('token_messenger')]),
    derive(tokenMessenger, [seed('remote_token_messenger'), domain]),
    derive(tokenMessenger, [seed('token_minter')]),
    derive(tokenMessenger, [seed('local_token'), mintBytes]),
    derive(tokenMessenger, [seed('token_pair'), domain, rawMessage.subarray(152, 184)]),
    deriveSolanaUsdcTokenAccount(feeRecipient, token, derive),
    derive(tokenMessenger, [seed('custody'), mintBytes]),
    derive(tokenMessenger, [seed('__event_authority')]),
  ]);
  return { programAddress, data: Buffer.from(mint.mint.data.slice(2), 'hex'), accounts: [
    account(feePayer, 3), account(feePayer, 2), account(authority), account(transmitter), account(usedNonce, 1),
    account(tokenMessenger), account(SYSTEM_PROGRAM), account(transmitterEvent), account(programAddress),
    account(messenger), account(remote), account(minter), account(local, 1), account(pair), account(feeAta, 1),
    account(expectedRecipient, 1), account(custody, 1), account(SOLANA_TOKEN_PROGRAM), account(messengerEvent), account(tokenMessenger),
  ] };
}

interface SolanaCompiledInstruction {
  programIdIndex: number;
  data: string;
}

interface SolanaTokenBalance {
  accountIndex: number;
  mint: string;
  uiTokenAmount: { amount: string; decimals: number };
}

export interface SolanaMintReceipt {
  slot?: number;
  transaction: { signatures?: readonly string[]; message: { accountKeys: readonly string[]; instructions: readonly SolanaCompiledInstruction[] } };
  meta: {
    err: unknown;
    loadedAddresses?: { writable: readonly string[]; readonly: readonly string[] };
    innerInstructions?: readonly { instructions: readonly SolanaCompiledInstruction[] }[];
    preTokenBalances?: readonly SolanaTokenBalance[];
    postTokenBalances?: readonly SolanaTokenBalance[];
  } | null;
}

type SolanaMint = Extract<CctpPreparedMint, { family: 'solana' }>;

export function verifiesSolanaMint(expected: SolanaMint, receipt: SolanaMintReceipt): boolean {
  const { meta, transaction: { message } } = receipt;
  if (!meta || meta.err !== null || !meta.preTokenBalances || !meta.postTokenBalances) return false;
  const keys = [...message.accountKeys, ...(meta.loadedAddresses?.writable ?? []), ...(meta.loadedAddresses?.readonly ?? [])];
  const accountIndex = keys.indexOf(expected.expectedRecipient);
  if (accountIndex < 0) return false;
  const data = Buffer.from(expected.mint.data.slice(2), 'hex');
  const instructions = [...message.instructions, ...(meta.innerInstructions?.flatMap(group => group.instructions) ?? [])];
  const calls = instructions.filter(instruction => {
    if (keys[instruction.programIdIndex] !== expected.programAddress) return false;
    try { return decodeBase58(instruction.data, data.length).equals(data); }
    catch { return false; }
  });
  if (calls.length !== 1) return false;
  const pre = meta.preTokenBalances.filter(balance => balance.accountIndex === accountIndex);
  const post = meta.postTokenBalances.filter(balance => balance.accountIndex === accountIndex);
  if (pre.length > 1 || post.length !== 1) return false;
  function valid(balance: SolanaTokenBalance) {
    return balance.mint === expected.token && balance.uiTokenAmount.decimals === 6 && /^\d{1,20}$/.test(balance.uiTokenAmount.amount);
  }
  if (!valid(post[0]!) || pre.some(balance => !valid(balance))) return false;
  return (BigInt(post[0]!.uiTokenAmount.amount) - BigInt(pre[0]?.uiTokenAmount.amount ?? '0')).toString() === expected.expectedAmountUnits;
}

export interface SolanaMintTransport {
  feePayer: string;
  deriveProgramAddress: SolanaAddressDeriver;
  getGenesisHash(): Promise<string>;
  getTokenMessengerFeeRecipient(): Promise<string>;
  getTokenAccountMint(address: string): Promise<string | undefined>;
  signMint(instruction: CctpSolanaInstruction): Promise<{ transactionHash: string; signedTransaction: string; lastValidBlockHeight?: number }>;
  assertSignedMint?(instruction: CctpSolanaInstruction, signedTransaction: string, transactionHash: string): Promise<void>;
  sendSignedTransaction(signedTransaction: string): Promise<string>;
  getTransaction(hash: string): Promise<SolanaMintReceipt | undefined>;
  getBlockHeight?(): Promise<number>;
}

export function createSolanaMintHandler(transport: SolanaMintTransport): CctpMintHandler {
  const route = requireCctpRoute(SOLANA_DOMAIN);
  const wrongNetwork = () => new CctpError('CCTP_WRONG_NETWORK', 'The Solana relayer must use the configured Devnet cluster.', 503);

  async function checkNetwork() {
    if (!(await transport.getGenesisHash()).startsWith(DEVNET_GENESIS_PREFIX)) throw wrongNetwork();
  }

  async function requireUsdcAccount(recipient: string, status: number) {
    const mint = await transport.getTokenAccountMint(recipient);
    if (mint !== route.usdc)
      throw new CctpError('CCTP_INVALID_SOLANA_TOKEN_ACCOUNT', 'The recipient must have an initialized, unfrozen Solana Devnet USDC token account.', status);
  }

  async function checked(prepared: CctpPreparedMint): Promise<SolanaMint> {
    if (prepared.family !== 'solana' || prepared.domain !== SOLANA_DOMAIN || prepared.token !== route.usdc ||
        prepared.programAddress !== route.messageTransmitter || prepared.tokenMessenger !== route.tokenMessenger) throw wrongNetwork();
    await checkNetwork();
    return prepared;
  }
  async function mintInstruction(expected: SolanaMint) {
    return buildSolanaMintInstruction(expected, { feePayer: transport.feePayer, feeRecipient: await transport.getTokenMessengerFeeRecipient(),
      destinationTokenMint: expected.token, derive: transport.deriveProgramAddress });
  }
  async function prepareMint(prepared: CctpPreparedMint): Promise<CctpMintSubmission> {
    const expected = await checked(prepared);
    await requireUsdcAccount(expected.expectedRecipient, 503);
    const signed = await transport.signMint(await mintInstruction(expected));
    return { ...signed, transactionHash: normalizeTransactionHash('solana', signed.transactionHash) };
  }
  async function broadcastMint(prepared: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission> {
    const expected = await checked(prepared);
    if (!submission.signedTransaction) throw new CctpError('CCTP_JOURNAL_MISMATCH', 'The saved Solana mint envelope is invalid.', 409);
    if (transport.assertSignedMint)
      await transport.assertSignedMint(await mintInstruction(expected), submission.signedTransaction, submission.transactionHash);
    try {
      const result = await transport.sendSignedTransaction(submission.signedTransaction);
      return { ...submission, broadcastStatus: result === submission.transactionHash ? 'submitted' : 'unknown' };
    } catch { return { ...submission, broadcastStatus: 'unknown' }; }
  }
  return {
    async validateWithdrawalRecipient(domain, recipient) {
      if (domain !== SOLANA_DOMAIN) throw wrongNetwork();
      await checkNetwork();
      await requireUsdcAccount(recipient, 409);
    },
    prepareMint, broadcastMint,
    async submitMint(prepared) { return broadcastMint(prepared, await prepareMint(prepared)); },
    async reconcileMint(prepared, transactionHash, submission) {
      const expected = await checked(prepared);
      const hash = normalizeTransactionHash('solana', transactionHash);
      let receipt = await transport.getTransaction(hash);
      if (!receipt && submission?.transactionHash === hash && submission.lastValidBlockHeight && transport.getBlockHeight &&
          await transport.getBlockHeight() > submission.lastValidBlockHeight) {
        // The receipt may have finalized between the first lookup and the height check.
        receipt = await transport.getTransaction(hash);
        if (!receipt) return { transactionHash: hash, status: 'failed' };
      }
      if (!receipt) return { transactionHash: hash, status: 'pending' };
      if (receipt.transaction.signatures?.[0] !== hash || !receipt.meta)
        return { transactionHash: hash, status: 'verification_failed' };
      return { transactionHash: hash, ledger: receipt.slot,
        status: receipt.meta.err !== null ? 'failed' : verifiesSolanaMint(expected, receipt) ? 'confirmed' : 'verification_failed' };
    },
  };
}
