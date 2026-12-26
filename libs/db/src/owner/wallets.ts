import { IsNull, type EntityManager } from 'typeorm';
import { MerchantWalletEntity } from '../entities/index.js';
import { unwrapReturningRows } from '../query-utils.js';
import type { OwnerScope } from './scope.js';

export type LinkedWallet = Pick<
  MerchantWalletEntity,
  'id' | 'family' | 'address' | 'verifiedChain' | 'role' | 'addedAt'
>;

export async function listOwnerWallets(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<MerchantWalletEntity[]> {
  return manager.find(MerchantWalletEntity, {
    where: { merchantId, removedAt: IsNull() },
    order: { addedAt: 'ASC', id: 'ASC' },
  });
}

export async function getOwnerWallet(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
): Promise<MerchantWalletEntity | null> {
  return manager.findOneBy(MerchantWalletEntity, { merchantId, id, removedAt: IsNull() });
}

export async function isWalletLinked(
  manager: EntityManager,
  { family, address }: { readonly family: string; readonly address: string },
): Promise<boolean> {
  return manager.existsBy(MerchantWalletEntity, { family, address, removedAt: IsNull() });
}

/** `null` when the wallet already works for a merchant. */
export async function linkWallet(
  manager: EntityManager,
  wallet: Omit<MerchantWalletEntity, 'id' | 'addedAt' | 'removedAt' | 'removedActionId'>,
): Promise<LinkedWallet | null> {
  const [row] = await manager.query<Pick<LinkedWallet, 'id' | 'addedAt'>[]>(
    `INSERT INTO merchant_wallets
       (merchant_id, family, address, verified_chain, role, link_signature, added_action_id, joined_action_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (family, address) WHERE removed_at IS NULL DO NOTHING
     RETURNING id, added_at AS "addedAt"`,
    [
      wallet.merchantId,
      wallet.family,
      wallet.address,
      wallet.verifiedChain,
      wallet.role,
      wallet.linkSignature,
      wallet.addedActionId,
      wallet.joinedActionId,
    ],
  );
  return row === undefined ? null : { ...wallet, ...row };
}

export async function removeOwnerWallet(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
  removedActionId: string,
): Promise<boolean> {
  const removed = unwrapReturningRows(
    await manager.query(
      `UPDATE merchant_wallets SET removed_at = now(), removed_action_id = $3
       WHERE merchant_id = $1 AND id = $2 AND removed_at IS NULL AND role <> 'owner'
       RETURNING id`,
      [merchantId, id, removedActionId],
    ),
  );
  return removed.length > 0;
}
