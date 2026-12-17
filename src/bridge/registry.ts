import type { Address } from 'viem';
import { CctpError, type CctpRoute, type EvmCctpRoute, type NonEvmCctpRoute } from './types.js';

export const CCTP_REGISTRY_VERSION = 1;
export const STELLAR_CCTP_DOMAIN = 27;
export const STELLAR_TESTNET_CCTP_FORWARDER = 'CA66Q2WFBND6V4UEB7RD4SAXSVIWMD6RA4X3U32ELVFGXV5PJK4T4VSZ';
export const STELLAR_TESTNET_USDC = 'CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA';

// https://developers.circle.com/cctp/references/contract-addresses
// https://developers.circle.com/stablecoins/usdc-contract-addresses
const EVM_TESTNET_MESSENGER = '0x8FE6B999Dc680CcFDD5Bf7EB0974218be2542DAA';
const EVM_TESTNET_TRANSMITTER = '0xE737e5cEBEEBa77EFE34D4aa090756590b1CE275';
type EvmTestnet = [domain: number, slug: string, label: string, chainId: number, usdc: Address, explorer: string, rpcUrl: string, transactionExplorer?: string];

const evmTestnets: readonly EvmTestnet[] = [
  [0, 'ethereum-sepolia', 'Ethereum Sepolia', 11155111, '0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238', 'https://sepolia.etherscan.io', 'https://ethereum-sepolia-rpc.publicnode.com'],
  [1, 'avalanche-fuji', 'Avalanche Fuji', 43113, '0x5425890298aed601595a70AB815c96711a31Bc65', 'https://testnet.snowtrace.io', 'https://api.avax-test.network/ext/bc/C/rpc'],
  [2, 'op-sepolia', 'OP Sepolia', 11155420, '0x5fd84259d66Cd46123540766Be93DFE6D43130D7', 'https://sepolia-optimism.etherscan.io', 'https://sepolia.optimism.io'],
  [3, 'arbitrum-sepolia', 'Arbitrum Sepolia', 421614, '0x75faf114eafb1BDbe2F0316DF893fd58CE46AA4d', 'https://sepolia.arbiscan.io', 'https://sepolia-rollup.arbitrum.io/rpc'],
  [6, 'base-sepolia', 'Base Sepolia', 84532, '0x036CbD53842c5426634e7929541eC2318f3dCF7e', 'https://base-sepolia.blockscout.com', 'https://sepolia.base.org'],
  [7, 'polygon-amoy', 'Polygon PoS Amoy', 80002, '0x41E94Eb019C0762f9Bfcf9Fb1E58725BfB0e7582', 'https://amoy.polygonscan.com', 'https://rpc-amoy.polygon.technology'],
  [10, 'unichain-sepolia', 'Unichain Sepolia', 1301, '0x31d0220469e10c4E71834a79b1f276d740d3768F', 'https://unichain-sepolia.blockscout.com', 'https://sepolia.unichain.org'],
  [11, 'linea-sepolia', 'Linea Sepolia', 59141, '0xFEce4462D57bD51A6A552365A011b95f0E16d9B7', 'https://sepolia.lineascan.build', 'https://rpc.sepolia.linea.build'],
  [12, 'codex-testnet', 'Codex Testnet', 812242, '0x6d7f141b6819C2c9CC2f818e6ad549E7Ca090F8f', 'https://explorer.codex-stg.xyz', 'https://rpc.codex-stg.xyz'],
  [13, 'sonic-testnet', 'Sonic Testnet', 14601, '0x0BA304580ee7c9a980CF72e55f5Ed2E9fd30Bc51', 'https://testnet.sonicscan.org', 'https://rpc.testnet.soniclabs.com'],
  [14, 'world-chain-sepolia', 'World Chain Sepolia', 4801, '0x66145f38cBAC35Ca6F1Dfb4914dF98F1614aeA88', 'https://sepolia.worldscan.org', 'https://worldchain-sepolia.g.alchemy.com/public'],
  [15, 'monad-testnet', 'Monad Testnet', 10143, '0x534b2f3A21130d7a60830c2Df862319e593943A3', 'https://testnet.monadexplorer.com', 'https://testnet-rpc.monad.xyz'],
  [16, 'sei-testnet', 'Sei Testnet', 1328, '0x4fCF1784B31630811181f670Aea7A7bEF803eaED', 'https://testnet.seiscan.io', 'https://evm-rpc-testnet.sei-apis.com'],
  [18, 'xdc-apothem', 'XDC Apothem', 51, '0xb5AB69F7bBada22B28e79C8FFAECe55eF1c771D4', 'https://testnet.xdcscan.com', 'https://erpc.apothem.network'],
  [19, 'hyperevm-testnet', 'HyperEVM Testnet', 998, '0x2B3370eE501B4a559b57D449569354196457D8Ab', 'https://testnet.purrsec.com', 'https://rpc.hyperliquid-testnet.xyz/evm'],
  [21, 'ink-testnet', 'Ink Testnet', 763373, '0xFabab97dCE620294D2B0b0e46C68964e326300Ac', 'https://explorer-sepolia.inkonchain.com', 'https://rpc-gel-sepolia.inkonchain.com'],
  [22, 'plume-testnet', 'Plume Testnet', 98867, '0xcB5f30e335672893c7eb944B374c196392C19D18', 'https://testnet-explorer.plume.org', 'https://testnet-rpc.plume.org'],
  [26, 'arc-testnet', 'Arc Testnet', 5042002, '0x3600000000000000000000000000000000000000', 'https://explorer.testnet.arc.io', 'https://rpc.testnet.arc.io'],
  [28, 'edge-testnet', 'EDGE Testnet', 33431, '0x2d9F7CAD728051AA35Ecdc472a14cf8cDF5CFD6B', 'https://edge-testnet.explorer.alchemy.com', 'https://edge-testnet.g.alchemy.com/public'],
  [29, 'injective-testnet', 'Injective Testnet', 1439, '0x0C382e685bbeeFE5d3d9C29e29E341fEE8E84C5d', 'https://testnet.blockscout.injective.network', 'https://k8s.testnet.json-rpc.injective.network'],
  [30, 'morph-hoodi', 'Morph Hoodi Testnet', 2910, '0x7433b41C6c5e1d58D4Da99483609520255ab661B', 'https://explorer-hoodi.morph.network', 'https://rpc-hoodi.morphl2.io'],
  [31, 'pharos-atlantic', 'Pharos Testnet', 688689, '0xcfC8330f4BCAB529c625D12781b1C19466A9Fc8B', 'https://pharos-testnet.socialscan.io', 'https://atlantic.dplabs-internal.com'],
  [32, 'cronos-testnet', 'Cronos Testnet', 338, '0xEb33dc5fac03833e132593659e1dE7256aB59794', 'https://explorer.cronos.org/testnet', 'https://evm-t3.cronos.org'],
  [33, 'plasma-testnet', 'Plasma Testnet', 9746, '0xE67Fb267022cBA8064Dd388CC2FED724F3120D9D', 'https://testnet.plasmascan.to', 'https://testnet-rpc.plasma.to'],
  [37, 'x-layer-testnet', 'X Layer Testnet', 1952, '0xDec90b78111Ba2fc6FC6d84d8B9ec159A2d4b9B3', 'https://www.okx.com/web3/explorer/xlayer-test', 'https://xlayertestrpc.okx.com'],
];

const evmRoutes = evmTestnets.map(([domain, slug, label, chainId, usdc, explorer, rpcUrl, transactionExplorer]): EvmCctpRoute => ({
  family: 'evm', domain, slug, label, chainId, usdc, network: 'testnet', explorer, rpcUrl,
  transactionExplorer: transactionExplorer ?? `${explorer}/tx/{hash}`,
  tokenMessenger: EVM_TESTNET_MESSENGER, messageTransmitter: EVM_TESTNET_TRANSMITTER,
  availability: 'configured', sourceSponsorship: 'smart_account_or_signed_authorization',
}));

const otherRoutes: readonly NonEvmCctpRoute[] = [
  {
    family: 'solana', domain: 5, slug: 'solana-devnet', label: 'Solana Devnet', network: 'devnet',
    explorer: 'https://explorer.solana.com/?cluster=devnet', transactionExplorer: 'https://explorer.solana.com/tx/{hash}?cluster=devnet',
    rpcUrl: 'https://api.devnet.solana.com', usdc: '4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU',
    tokenMessenger: 'CCTPV2vPZJS2u2BBsUoscuikbYjnpFmbFsvVuJdgUMQe', messageTransmitter: 'CCTPV2Sm4AdWt5296sk4P66VBZ7bEhcARwFaaS9YPbeC',
    availability: 'configured', sourceSponsorship: 'transaction_fee_payer',
  },
  {
    family: 'sui', domain: 8, slug: 'sui-testnet', label: 'Sui Testnet', network: 'testnet',
    explorer: 'https://suiscan.xyz/testnet', transactionExplorer: 'https://suiscan.xyz/testnet/tx/{hash}', rpcUrl: 'https://fullnode.testnet.sui.io:443',
    usdc: '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC',
    tokenMessenger: '0x267d3c0cb776eace2840f27e4d33da9c6d952f9749403f1fe6579f4962ed3c64',
    messageTransmitter: '0xe9678cd42a81886e18e21361088071f275105636a4d3751e1d7f255211f73bbe',
    availability: 'iris_unavailable', sourceSponsorship: 'gas_objects',
  },
  {
    family: 'aptos', domain: 9, slug: 'aptos-testnet', label: 'Aptos Testnet', network: 'testnet',
    explorer: 'https://explorer.aptoslabs.com/?network=testnet', transactionExplorer: 'https://explorer.aptoslabs.com/txn/{hash}?network=testnet',
    rpcUrl: 'https://api.testnet.aptoslabs.com/v1',
    usdc: '0x69091fbab5f7d635ee7ac5098cf0c1efbe31d68fec0f2cd565e8d168daf52832',
    tokenMessenger: '0xc601d3f7b89b77b552726d5d84cbf2a6d3e8a73adbbee3f09fad169a3286bb59',
    messageTransmitter: '0xa582dc019ae17b0485f7d3fcc4ca85bea7941e3b70a4b682cea22759f36e711f',
    availability: 'configured', sourceSponsorship: 'transaction_fee_payer',
  },
  {
    family: 'starknet', domain: 25, slug: 'starknet-sepolia', label: 'Starknet Sepolia', network: 'testnet',
    explorer: 'https://sepolia.voyager.online', transactionExplorer: 'https://sepolia.voyager.online/tx/{hash}',
    usdc: '0x0512feAc6339Ff7889822cb5aA2a86C848e9D392bB0E3E237C008674feeD8343',
    tokenMessenger: '0x04bDdE1E09a4B09a2F95d893D94a967b7717eB85A3f6dEcA8c080Ee01fBc3370',
    messageTransmitter: '0x04db7926C64f1f32a840F3Fa95cB551f3801a3600Bae87aF87807A54DCE12Fe8',
    availability: 'configured', sourceSponsorship: 'wallet_paymaster',
  },
  {
    family: 'stellar', domain: STELLAR_CCTP_DOMAIN, slug: 'stellar-testnet', label: 'Stellar Testnet', network: 'testnet',
    explorer: 'https://stellar.expert/explorer/testnet', transactionExplorer: 'https://stellar.expert/explorer/testnet/tx/{hash}',
    rpcUrl: 'https://soroban-testnet.stellar.org', usdc: STELLAR_TESTNET_USDC,
    tokenMessenger: 'CDNG7HXAPBWICI2E3AUBP3YZWZELJLYSB6F5CC7WLDTLTHVM74SLRTHP',
    messageTransmitter: 'CBJ6MTCKKZG73PMDZCJMSFRD7DQEMI4FKDH7CGDSV4W6FHCRBCQAVVJY',
    availability: 'configured', sourceSponsorship: 'soroban_authorization',
  },
];

export const CCTP_TESTNET_ROUTES: readonly Readonly<CctpRoute>[] = Object.freeze(
  [...evmRoutes, ...otherRoutes].toSorted((a, b) => a.domain - b.domain).map(route => Object.freeze(route)),
);

const routes = new Map(CCTP_TESTNET_ROUTES.map(route => [route.domain, route]));

const chainAliases: Readonly<Record<string, number>> = Object.freeze({
  ethereum: 0,
  sepolia: 0,
  'ethereum-sepolia': 0,
  avalanche: 1,
  fuji: 1,
  'avalanche-fuji': 1,
  optimism: 2,
  'op-sepolia': 2,
  arbitrum: 3,
  'arbitrum-sepolia': 3,
  solana: 5,
  'solana-devnet': 5,
  'solana:devnet': 5,
  base: 6,
  'base-sepolia': 6,
  polygon: 7,
  amoy: 7,
  'polygon-amoy': 7,
  sui: 8,
  'sui-testnet': 8,
  aptos: 9,
  'aptos-testnet': 9,
  unichain: 10,
  'unichain-sepolia': 10,
  linea: 11,
  'linea-sepolia': 11,
  'codex-testnet': 12,
  sonic: 13,
  'sonic-testnet': 13,
  worldchain: 14,
  'world-chain-sepolia': 14,
  monad: 15,
  'monad-testnet': 15,
  sei: 16,
  'sei-testnet': 16,
  xdc: 18,
  'xdc-apothem': 18,
  hyperevm: 19,
  'hyperevm-testnet': 19,
  ink: 21,
  'ink-testnet': 21,
  plume: 22,
  'plume-testnet': 22,
  starknet: 25,
  'starknet-sepolia': 25,
  arc: 26,
  'arc-testnet': 26,
  stellar: 27,
  'stellar-testnet': 27,
  'stellar:testnet': 27,
  edge: 28,
  'edge-testnet': 28,
  injective: 29,
  'injective-testnet': 29,
  morph: 30,
  'morph-hoodi': 30,
  pharos: 31,
  'pharos-atlantic': 31,
  cronos: 32,
  'cronos-testnet': 32,
  plasma: 33,
  'plasma-testnet': 33,
  'x-layer': 37,
  'x-layer-testnet': 37,
});

export function getCctpRoute(domain: number): Readonly<CctpRoute> | undefined {
  return routes.get(domain);
}

export function resolveCctpRoute(chain: string | number | undefined | null): Readonly<CctpRoute> | undefined {
  if (chain === undefined || chain === null) return getCctpRoute(STELLAR_CCTP_DOMAIN);
  if (typeof chain === 'number') return getCctpRoute(chain);
  const trimmed = chain.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    const byDomain = routes.get(numeric);
    if (byDomain) return byDomain;
    return CCTP_TESTNET_ROUTES.find(route => route.family === 'evm' && route.chainId === numeric);
  }
  const normalized = trimmed.toLowerCase().replace(/[_\s]+/g, '-').replace(/^stellar:/, 'stellar-');
  const alias = chainAliases[normalized];
  if (alias !== undefined) return routes.get(alias);
  return CCTP_TESTNET_ROUTES.find(route =>
    route.slug.toLowerCase() === normalized || route.label.toLowerCase() === trimmed.toLowerCase());
}

export function requireCctpRoute(domain: number): Readonly<CctpRoute> {
  const route = getCctpRoute(domain);
  if (!route) throw new CctpError('CCTP_UNSUPPORTED_DOMAIN', 'The selected domain is outside the CCTP USDC Testnet registry.');
  return route;
}

export function bridgeRoutes(sourceDomain: number, destinationDomain: number) {
  const source = requireCctpRoute(sourceDomain);
  const destination = requireCctpRoute(destinationDomain);
  if ((source.family === 'stellar') === (destination.family === 'stellar'))
    throw new CctpError('CCTP_INVALID_ROUTE', 'Choose one CCTP source or destination on Stellar Testnet.');
  return { source, destination };
}
