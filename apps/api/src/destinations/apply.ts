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
import { familyFromNetwork } from '@app/domain';
import type { EntityManager } from 'typeorm';
import {
  activeChanged,
  alreadyActive,
  alreadyRetired,
  type DestinationSetPlan,
} from './plan.js';
import type { DestinationWallet } from './wallet.js';

export interface PinnedWallet {
  readonly wallet: DestinationWallet;
  readonly id: string;
  readonly createdAt: Date;
  readonly changeId: string;
}

export async function applyDestinationSet(
  manager: EntityManager,
  scope: OwnerScope,
  { items }: DestinationSetPlan,
  signed: SignedAction,
): Promise<PinnedWallet[]> {
  await lockOwnerMerchant(manager, scope);
  const pinned: PinnedWallet[] = [];
  for (const { wallet, replaced } of items) {
    const current = await findActiveOwnerDestination(manager, scope, wallet.network);
    if ((current?.id ?? null) !== (replaced?.id ?? null)) {
      throw activeChanged('destination');
    }
    const isReplaced =
      replaced === null || (await replaceOwnerDestination(manager, scope, replaced.id)) !== null;
    if (!isReplaced) throw activeChanged('destination');
    pinned.push(
      await pinWallet(manager, scope, wallet, signed, {
        replacedCaip10: replaced?.caip10 ?? null,
        field: 'destination',
      }),
    );
  }
  return pinned;
}

export async function pinWallet(
  manager: EntityManager,
  scope: OwnerScope,
  wallet: DestinationWallet,
  signed: SignedAction,
  { replacedCaip10, field }: { readonly replacedCaip10: string | null; readonly field: string },
): Promise<PinnedWallet> {
  const { id: changeId } = await recordDestinationChange(manager, signed, {
    action: replacedCaip10 === null ? 'add' : 'change',
    family: wallet.family,
    network: wallet.network,
    livemode: wallet.livemode,
    old: replacedCaip10,
    new: wallet.caip10,
  });
  const pinned = await activateOwnerDestination(manager, scope, {
    ...wallet,
    activatedActionId: changeId,
  });
  if (pinned === null) throw alreadyActive(field, wallet.networkName);
  return { wallet, ...pinned, changeId };
}

export async function applyDestinationRetire(
  manager: EntityManager,
  scope: OwnerScope,
  { id, network, livemode, caip10 }: DestinationEntity,
  signed: SignedAction,
): Promise<{ readonly retiredAt: Date; readonly changeId: string }> {
  const retired = await retireOwnerDestination(manager, scope, id);
  if (retired === null) throw alreadyRetired();
  const { id: changeId } = await recordDestinationChange(manager, signed, {
    action: 'retire',
    family: familyFromNetwork(network),
    network,
    livemode,
    old: caip10,
    new: null,
  });
  return { retiredAt: retired.updatedAt, changeId };
}
