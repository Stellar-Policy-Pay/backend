import type { xdr } from '@stellar/stellar-sdk';
import type { Address, Hex } from 'viem';

export type CctpFamily = 'evm' | 'solana' | 'aptos' | 'starknet' | 'sui' | 'stellar';
export type CctpSourceSponsorship = 'smart_account_or_signed_authorization' | 'transaction_fee_payer' |
  'gas_objects' | 'wallet_paymaster' | 'soroban_authorization';

interface RouteFields {
  domain: number;
  slug: string;
  label: string;
  network: string;
  explorer: string;
  transactionExplorer: string;
  rpcUrl?: string;
  usdc: string;
  tokenMessenger: string;
  messageTransmitter: string;
  availability: 'configured' | 'iris_unavailable';
  sourceSponsorship: CctpSourceSponsorship;
}

export interface EvmCctpRoute extends RouteFields {
  family: 'evm';
  chainId: number;
  usdc: Address;
  tokenMessenger: Address;
  messageTransmitter: Address;
}

export interface NonEvmCctpRoute extends RouteFields {
  family: Exclude<CctpFamily, 'evm'>;
  chainId?: never;
}

export type CctpRoute = EvmCctpRoute | NonEvmCctpRoute;

export class CctpError extends Error {
  constructor(readonly code: string, message: string, readonly status = 400) {
    super(message);
  }
}

export interface CctpRecipient {
  address: string;
  bytes32: Hex;
  kind: 'account' | 'solana_usdc_token_account';
}

export interface CctpIntent {
  direction: 'deposit' | 'withdrawal';
  registryVersion: number;
  sourceDomain: number;
  destinationDomain: number;
  sourceAddress: string;
  destinationAddress: string;
  amountUnits: string;
  maxFeeUnits: string;
  finalityThreshold: 2000;
  sender: Hex;
  recipient: Hex;
  destinationCaller: Hex;
  burnToken: Hex;
  mintRecipient: Hex;
  messageSender: Hex;
  hookData: Hex;
  transferId?: Hex;
}

export interface CctpDepositInput {
  sourceDomain: number;
  sourceAddress: string;
  vaultAddress: string;
  amountUnits: string;
  maxFeeUnits: string;
  transferId?: Hex;
}

export interface CctpWithdrawalInput {
  sourceAddress: string;
  destinationDomain: number;
  recipient: string;
  amountUnits: string;
  maxFeeUnits: string;
}

export interface CctpPreparedWithdrawal {
  intent: CctpIntent;
  amountStellarUnits: string;
  maxFeeStellarUnits: string;
}

export interface CctpEvmCall {
  to: Address;
  data: Hex;
  value: '0x0';
}

export interface CctpStarknetCall {
  contractAddress: string;
  entrypoint: string;
  calldata: readonly Hex[];
}

export interface CctpAptosScript {
  bytecode: Hex;
  functionArguments: readonly (
    { type: 'u32' | 'u64'; value: string } |
    { type: 'address' | 'vector_u8'; value: Hex }
  )[];
}

export interface CctpSolanaBurn {
  programAddress: string;
  data: Hex;
  owner: string;
  usdcMint: string;
  messageTransmitter: string;
  destinationDomain: number;
}

export interface CctpSuiBurn {
  sender: string;
  amountUnits: string;
  maxFeeUnits: string;
  destinationDomain: number;
  mintRecipient: Hex;
  destinationCaller: Hex;
  hookData: Hex;
  finalityThreshold: 2000;
}

type DepositCall =
  { family: 'evm'; chainId: number; approval: CctpEvmCall; burn: CctpEvmCall } |
  { family: 'starknet'; approval: CctpStarknetCall; burn: CctpStarknetCall } |
  { family: 'aptos'; burn: CctpAptosScript } |
  { family: 'solana'; burn: CctpSolanaBurn } |
  { family: 'sui'; burn: CctpSuiBurn };

export type CctpPreparedDeposit = { intent: CctpIntent } & DepositCall;

export interface CctpIrisMessage {
  status: string;
  cctpVersion?: number;
  message?: Hex;
  attestation?: Hex;
}

export interface CctpQuote {
  sourceDomain: number;
  destinationDomain: number;
  amountUnits: string;
  maxFeeUnits: string;
  netAmountUnits: string;
  minimumFeeBps: number;
  finalityThreshold: 2000;
}

export interface CctpIrisClient {
  quoteStandard(sourceDomain: number, destinationDomain: number, amountUnits: string): Promise<CctpQuote>;
  getMessages(sourceDomain: number, transactionHash: string): Promise<readonly CctpIrisMessage[]>;
}

export interface CctpVerifiedAttestation {
  intent: CctpIntent;
  nonce: Hex;
  message: Hex;
  attestation: Hex;
  feeUnits: string;
  netAmountUnits: string;
}

interface MintEvidence {
  domain: number;
  message: Hex;
  attestation: Hex;
  nonce: Hex;
  sourceDomain: number;
  expectedSender: Hex;
  expectedAmountUnits: string;
  expectedRecipient: string;
  expectedRecipientBytes32: Hex;
  tokenMessenger: string;
  messageTransmitter: string;
  token: string;
}

type MintCall =
  { family: 'stellar'; contract: string; method: 'mint_and_forward'; operation: xdr.Operation } |
  { family: 'evm'; chainId: number; mint: CctpEvmCall } |
  { family: 'starknet'; mint: CctpStarknetCall } |
  { family: 'aptos'; mint: CctpAptosScript } |
  { family: 'solana'; programAddress: string; mint: { data: Hex } } |
  { family: 'sui'; mint: { message: Hex; attestation: Hex } };

export type CctpPreparedMint = MintEvidence & MintCall;

export interface CctpMintSubmission {
  transactionHash: string;
  signedTransaction?: string;
  relayTaskId?: string;
  expiresAt?: number;
  preparedLedger?: number;
  lastValidBlockHeight?: number;
  broadcastStatus?: 'submitted' | 'unknown';
}

export interface CctpRelayer {
  supports(domain: number): boolean;
  validateWithdrawalRecipient?(domain: number, recipient: string): Promise<void>;
  prepareMint?(prepared: CctpPreparedMint): Promise<CctpMintSubmission | undefined>;
  broadcastMint?(prepared: CctpPreparedMint, submission: CctpMintSubmission): Promise<CctpMintSubmission>;
  submitMint(prepared: CctpPreparedMint): Promise<CctpMintSubmission>;
  reconcileMint(prepared: CctpPreparedMint, transactionHash: string, submission?: CctpMintSubmission): Promise<{
    status: 'pending' | 'failed' | 'confirmed' | 'verification_failed';
    transactionHash: string;
    ledger?: number;
  }>;
}

export interface CctpSourceSponsor {
  supports(domain: number): boolean;
  prepareBurn(prepared: CctpPreparedDeposit): Promise<{ feePayer: string; signingPayload: string }>;
  submitBurn(prepared: CctpPreparedDeposit, signedPayload: string): Promise<{ transactionHash: string }>;
}
