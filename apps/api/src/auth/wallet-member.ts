import { CHAIN_FAMILIES } from '@app/chain';
import { findWalletMember, type WalletMember } from '@app/db';
import { parseCaip10 } from '@zkpay/core';
import type { SessionAuth } from '../common/http.types.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export interface SignedInWallet extends Pick<SessionAuth, 'family' | 'address' | 'wallet'> {
  readonly chain: string;
}

/** A contract wallet is only itself on the chain it signed in on. */
export async function findMerchantOfWallet(
  { family, chain, address, wallet }: SignedInWallet,
  runtime: ApiRuntimeService,
): Promise<WalletMember | null> {
  const member = await findWalletMember(runtime.dataSource.manager, { family, address });
  if (member === null) return null;
  if (member.verifiedChain !== null) {
    return wallet === 'contract' && member.verifiedChain === chain ? member : null;
  }
  if (wallet === 'eoa') return member;

  // A key wallet that delegated its code (EIP-7702) signs in as a contract.
  const isDelegated = await CHAIN_FAMILIES.get(family)?.auth.canContractWalletMatchEoa?.({
    chain,
    address,
    reader: runtime.getReader(chain),
  });
  return isDelegated === true ? member : null;
}

export function verifiedChainOf({ account, wallet }: Pick<SessionAuth, 'account' | 'wallet'>): string | null {
  return wallet === 'contract' ? chainOfAccount(account) : null;
}

export function chainOfAccount(account: string): string {
  return parseCaip10(account)?.chain ?? account;
}
