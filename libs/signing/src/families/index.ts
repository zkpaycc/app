import { FamilyList } from '@app/domain';
import type { SigningFamilyDriver } from './contract.js';
import { eip155SigningDriver } from './eip155.js';
import { solanaSigningDriver } from './solana.js';
import { suiSigningDriver } from './sui.js';

export type * from './contract.js';
export * from './eip155.js';
export * from './solana.js';
export * from './sui.js';

export const SIGNING_FAMILIES = new FamilyList<SigningFamilyDriver>({
  eip155: eip155SigningDriver,
  solana: solanaSigningDriver,
  sui: suiSigningDriver,
});
