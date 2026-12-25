import { CHAIN_FAMILIES } from '@app/chain';
import {
  getOwnerWallet,
  isWalletLinked,
  type MerchantWalletEntity,
  type OwnerScope,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
} from '@app/domain';
import type { z } from 'zod';
import { invalidRequest } from '../common/input.js';
import { notFound } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { walletLink } from '../schemas/team.js';

export interface InvitedWallet {
  readonly family: string;
  readonly address: string;
  readonly role: 'staff';
}

export async function planWalletLink(
  { family, address, role }: Pick<z.output<typeof walletLink>, 'family' | 'address' | 'role'>,
  { dataSource }: ApiRuntimeService,
): Promise<InvitedWallet> {
  if (CHAIN_FAMILIES.get(family) === undefined) {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.unsupportedFamily,
      `A "${family}" wallet cannot sign in yet.`,
      { param: 'family' },
    );
  }
  if (role !== 'staff') {
    throw new ApiDomainError(
      422,
      API_ERROR_CODES.roleNotAllowed,
      'Only staff can be invited. An account keeps the owner it was created with.',
      { param: 'role' },
    );
  }
  const invited: InvitedWallet = { family, address: toStoredAddress(family, address), role: 'staff' };
  if (await isWalletLinked(dataSource.manager, invited)) throw alreadyLinked();
  return invited;
}

export async function findRemovable(
  scope: OwnerScope,
  id: string,
  { dataSource }: ApiRuntimeService,
): Promise<MerchantWalletEntity> {
  const wallet = await getOwnerWallet(dataSource.manager, scope, id);
  if (wallet === null) throw notFound('Wallet', 'wallet_id');
  if (wallet.role === 'owner') {
    throw new ApiDomainError(
      409,
      API_ERROR_CODES.ownerNotRemovable,
      'The owner wallet cannot be removed.',
    );
  }
  return wallet;
}

export function alreadyLinked(): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.walletAlreadyLinked,
    'This wallet already belongs to a merchant account.',
  );
}

function toStoredAddress(family: string, address: string): string {
  try {
    return canonicalAccountAddress(family, address);
  } catch {
    throw invalidRequest(`address is not a wallet address of ${family}.`, 'address');
  }
}
