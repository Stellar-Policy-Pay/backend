import { requireCctpRoute } from './registry.js';
import type { CctpPreparedMint, CctpSuiBurn } from './types.js';

// https://developers.circle.com/cctp/quickstarts/transfer-usdc-sui-arc
const state = {
  messageTransmitter: '0xfee3a2b47f9ef2de2405fc63d79194307945f8ea768815cfc46083bc20fbe6ed',
  tokenMessenger: '0x72cb55cd14d01e6361386d6ea93eecda9fa1efc3c202b8dd69c1e4683e4c0ca0',
  handler: '0xfbd9c0517c4f0e1817445ee2be598806e3c392a465d7e3d773d1055f3f0eed32',
  treasury: '0x7170137d4a6431bf83351ac025baf462909bffe2877d87716374fb42b9629ebe',
  handlerPackage: '0xbe8479044396a45e07de2c7f14789c35b8338406eebc53b2527da56839a91561',
  clock: '0x6',
  denyList: '0x403',
};

export interface SuiTransactionBuilder<Argument> {
  setSender(sender: string): void;
  object(id: string): Argument;
  withdrawal(input: { type: string; amount: bigint }): Argument;
  pure: {
    address(value: string): Argument;
    u32(value: number): Argument;
    u256(value: bigint): Argument;
    vector(type: 'u8', value: number[]): Argument;
  };
  moveCall(call: {
    target: `${string}::${string}::${string}`;
    arguments: Argument[];
    typeArguments?: string[];
  }): readonly Argument[];
}

function vectorBytes(hex: string): number[] {
  return [...Buffer.from(hex.slice(2), 'hex')];
}

export function buildSuiBurnTransaction<Argument>(tx: SuiTransactionBuilder<Argument>, burn: CctpSuiBurn): void {
  const { tokenMessenger, usdc } = requireCctpRoute(8);
  tx.setSender(burn.sender);
  const [coin] = tx.moveCall({ target: '0x2::coin::redeem_funds', typeArguments: [usdc],
    arguments: [tx.withdrawal({ type: usdc, amount: BigInt(burn.amountUnits) })] });
  const [burnReceipt, returnedCoin] = tx.moveCall({ target: `${tokenMessenger}::deposit_for_burn::deposit_for_burn`,
    typeArguments: [usdc], arguments: [coin!, tx.pure.u32(burn.destinationDomain), tx.pure.address(burn.mintRecipient),
      tx.pure.address(burn.destinationCaller), tx.pure.u256(BigInt(burn.maxFeeUnits)), tx.pure.u32(burn.finalityThreshold),
      tx.pure.vector('u8', vectorBytes(burn.hookData)), tx.object(state.tokenMessenger)] });
  const [completeBurn] = tx.moveCall({ target: `${state.handlerPackage}::handler::burn`, arguments: [
    tx.object(state.handler), burnReceipt!, returnedCoin!, tx.object(state.denyList), tx.object(state.treasury),
  ] });
  tx.moveCall({ target: `${tokenMessenger}::deposit_for_burn::complete_burn`,
    typeArguments: [usdc, `${state.handlerPackage}::handler::Auth`],
    arguments: [completeBurn!, tx.object(state.tokenMessenger), tx.object(state.messageTransmitter)] });
}

export function buildSuiMintTransaction<Argument>(tx: SuiTransactionBuilder<Argument>, mint: Extract<CctpPreparedMint, { family: 'sui' }>): void {
  const { tokenMessenger, messageTransmitter, usdc } = requireCctpRoute(8);
  const [receipt] = tx.moveCall({ target: `${messageTransmitter}::receive_message::receive_message`, arguments: [
    tx.pure.vector('u8', vectorBytes(mint.message)), tx.pure.vector('u8', vectorBytes(mint.attestation)), tx.object(state.messageTransmitter),
  ] });
  const [mintReceipt] = tx.moveCall({ target: `${tokenMessenger}::handle_receive_message::prepare_mint`,
    typeArguments: [usdc], arguments: [receipt!, tx.object(state.tokenMessenger), tx.object(state.clock)] });
  const [completeMint] = tx.moveCall({ target: `${state.handlerPackage}::handler::mint`, arguments: [
    tx.object(state.handler), mintReceipt!, tx.object(state.tokenMessenger), tx.object(state.treasury), tx.object(state.denyList),
  ] });
  tx.moveCall({ target: `${tokenMessenger}::handle_receive_message::complete_mint`,
    typeArguments: [usdc, `${state.handlerPackage}::handler::Auth`], arguments: [completeMint!, tx.object(state.tokenMessenger), tx.object(state.messageTransmitter)] });
}
