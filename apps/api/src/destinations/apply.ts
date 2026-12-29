import {
  activateOwnerDestination,
  findActiveOwnerDestination,
  lockOwnerMerchant,
  recordDestinationChange,
  replaceOwnerDestination,
  retireOwnerDestination,
  type DestinationEntity,
  type OwnerScope,
  type SignedAction,
} from '@app/db';
import type { EntityManager } from 'typeorm';
import {
  activeChanged,
  alreadyActive,
  alreadyRetired,
  type DestinationPlan,
} from './plan.js';
import type { DestinationWallet } from './wallet.js';

export interface PinnedWallet {
  readonly id: string;
  readonly createdAt: Date;
  readonly changeId: string;
}

/** Another request may have changed the same wallets since the plan was made, so each write checks. */
export async function applyDestinationSet(
  manager: EntityManager,
  scope: OwnerScope,
  { wallet, replaced }: DestinationPlan,
  signed: SignedAction,
): Promise<PinnedWallet> {
  await lockOwnerMerchant(manager, scope);
  const current = await findActiveOwnerDestination(manager, scope, wallet.family);
  if ((current?.id ?? null) !== (replaced?.id ?? null)) {
    throw activeChanged('destination');
  }
  const isReplaced =
    replaced === null || (await replaceOwnerDestination(manager, scope, replaced.id)) !== null;
  if (!isReplaced) throw activeChanged('destination');
  return pinWallet(manager, scope, wallet, signed, {
    replacedCaip10: replaced?.caip10 ?? null,
    field: 'destination',
  });
}

export async function pinWallet(
  manager: EntityManager,
  scope: OwnerScope,
  wallet: DestinationWallet,
  signed: SignedAction,
  { replacedCaip10, field }: { readonly replacedCaip10: string | null; readonly field: string },
): Promise<PinnedWallet> {
  const pinned = await activateOwnerDestination(manager, scope, {
    ...wallet,
    ownerSignature: signed.signature,
  });
  if (pinned === null) throw alreadyActive(field);
  const { id: changeId } = await recordDestinationChange(manager, signed, {
    action: replacedCaip10 === null ? 'add' : 'change',
    family: wallet.family,
    old: replacedCaip10,
    new: wallet.caip10,
  });
  return { ...pinned, changeId };
}

export async function applyDestinationRetire(
  manager: EntityManager,
  scope: OwnerScope,
  { id, family, caip10 }: DestinationEntity,
  signed: SignedAction,
): Promise<{ readonly retiredAt: Date; readonly changeId: string }> {
  const retired = await retireOwnerDestination(manager, scope, id);
  if (retired === null) throw alreadyRetired();
  const { id: changeId } = await recordDestinationChange(manager, signed, {
    action: 'retire',
    family,
    old: caip10,
    new: null,
  });
  return { retiredAt: retired.updatedAt, changeId };
}
