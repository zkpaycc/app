import { CHAIN_FAMILIES } from '@app/chain';
import type { SessionAuth } from '../common/http.types.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { chainOfAccount } from './wallet-member.js';

export async function isSignedByWallet(
  { family, address, account }: Pick<SessionAuth, 'family' | 'address' | 'account'>,
  text: string,
  signature: string,
  runtime: ApiRuntimeService,
): Promise<boolean> {
  const isGenuine = await CHAIN_FAMILIES.get(family)?.auth.verifyTextSignature({
    address,
    text,
    signature,
    pool: runtime.getPool(chainOfAccount(account)),
  });
  return isGenuine === true;
}
