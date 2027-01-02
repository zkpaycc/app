import { FamilyList } from '@app/domain';
import type { ChainFamilyDriver } from './contract.js';
import { eip155ChainFamily } from './eip155.js';
import { solanaChainFamily } from './solana.js';
import { suiChainFamily } from './sui.js';

export * from './contract.js';
export { buildSolanaSignInText, type SolanaSignInInput } from './solana-sign-in.js';

export const CHAIN_FAMILIES = new FamilyList<ChainFamilyDriver>({
  eip155: eip155ChainFamily,
  solana: solanaChainFamily,
  sui: suiChainFamily,
});
