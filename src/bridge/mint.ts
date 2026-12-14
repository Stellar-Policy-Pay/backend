import { aptosMint, evmMint, solanaMint, starknetMint } from './calls.js';
import { prepareStellarMint } from './intent.js';
import { getCctpRoute, requireCctpRoute, STELLAR_TESTNET_CCTP_FORWARDER } from './registry.js';
import { CctpError, type CctpPreparedMint, type CctpRelayer, type CctpVerifiedAttestation } from './types.js';
import { normalizeAddress } from './wire.js';

export function prepareDestinationMint(verified: CctpVerifiedAttestation): CctpPreparedMint {
  const { intent, nonce, message, attestation, netAmountUnits } = verified;
  const destination = requireCctpRoute(intent.destinationDomain);
  const expectedRecipient = intent.destinationAddress;
  const { bytes32: expectedRecipientBytes32 } = normalizeAddress(destination.family, expectedRecipient, true);
  const evidence = {
    domain: destination.domain, nonce, message, attestation, sourceDomain: intent.sourceDomain, expectedSender: intent.sender,
    expectedAmountUnits: destination.family === 'stellar' ? String(BigInt(netAmountUnits) * 10n) : netAmountUnits,
    expectedRecipient, expectedRecipientBytes32, tokenMessenger: destination.tokenMessenger,
    messageTransmitter: destination.messageTransmitter, token: destination.usdc,
  };
  switch (destination.family) {
    case 'stellar': return { ...evidence, family: 'stellar', contract: STELLAR_TESTNET_CCTP_FORWARDER,
      method: 'mint_and_forward', operation: prepareStellarMint(message, attestation) };
    case 'evm': return { ...evidence, family: 'evm', chainId: destination.chainId, mint: evmMint(destination.messageTransmitter, verified) };
    case 'solana': return { ...evidence, family: 'solana', programAddress: destination.messageTransmitter, mint: solanaMint(verified) };
    case 'aptos': return { ...evidence, family: 'aptos', mint: aptosMint(verified) };
    case 'starknet': return { ...evidence, family: 'starknet', mint: starknetMint(destination.messageTransmitter, verified) };
    case 'sui': return { ...evidence, family: 'sui', mint: { message, attestation } };
  }
}

export type CctpMintHandler = Pick<CctpRelayer, 'validateWithdrawalRecipient' | 'prepareMint' | 'broadcastMint' | 'submitMint' | 'reconcileMint'>;

export function routeCctpRelayers(handlers: ReadonlyMap<number, CctpMintHandler>): CctpRelayer {
  const configured = new Map(handlers);
  function handler(domain: number) {
    return getCctpRoute(domain)?.availability === 'configured' ? configured.get(domain) : undefined;
  }
  function requireHandler(domain: number): CctpMintHandler {
    const available = handler(domain);
    if (!available) throw new CctpError('CCTP_RELAYER_UNAVAILABLE', 'The destination relayer is unavailable for this Testnet route.', 503);
    return available;
  }
  return {
    supports: domain => !!handler(domain),
    async validateWithdrawalRecipient(domain, recipient) { await requireHandler(domain).validateWithdrawalRecipient?.(domain, recipient); },
    async prepareMint(prepared) { return requireHandler(prepared.domain).prepareMint?.(prepared); },
    async broadcastMint(prepared, submission) {
      const broadcast = requireHandler(prepared.domain).broadcastMint;
      if (!broadcast) throw new CctpError('CCTP_RELAY_RETRY_UNAVAILABLE', 'The destination relayer cannot rebroadcast a saved mint.', 503);
      return broadcast(prepared, submission);
    },
    submitMint: async prepared => requireHandler(prepared.domain).submitMint(prepared),
    reconcileMint: async (prepared, hash, submission) => requireHandler(prepared.domain).reconcileMint(prepared, hash, submission),
  };
}
