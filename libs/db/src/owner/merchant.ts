import type { EntityManager } from 'typeorm';
import { MerchantEntity, MerchantWalletEntity } from '../entities/index.js';
import type { OwnerScope } from './scope.js';

export async function createMerchant(
  manager: EntityManager,
  displayName: string,
): Promise<MerchantEntity> {
  return manager.save(MerchantEntity, { displayName });
}

export async function getOwnerMerchant(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<MerchantEntity> {
  return manager.findOneByOrFail(MerchantEntity, { id: merchantId });
}

/** The one wallet that can sign changes. It is set when the account is created, and never replaced. */
export async function getOwnerWalletOf(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<MerchantWalletEntity> {
  return manager.findOneByOrFail(MerchantWalletEntity, { merchantId, role: 'owner' });
}

export async function updateOwnerMerchant(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  change: Partial<
    Pick<
      MerchantEntity,
      | 'displayName'
      | 'toleranceBps'
      | 'fastReturnMode'
      | 'fastReturnMaxUsdCents'
      | 'autoRedirectSeconds'
      | 'defaultRedirectUrl'
      | 'defaultCancelUrl'
    >
  >,
): Promise<void> {
  await manager.update(MerchantEntity, { id: merchantId }, { ...change, updatedAt: () => 'now()' });
}

/** Serializes per-merchant writes that enforce invariants across multiple rows. Belongs in a transaction. */
export async function lockOwnerMerchant(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<void> {
  await manager.query('SELECT FROM merchants WHERE id = $1 FOR NO KEY UPDATE', [merchantId]);
}

export async function lockMerchantChannelKey(
  manager: EntityManager,
  merchantId: string,
  referenceId: string,
): Promise<void> {
  await manager.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
    `zkpay:channel:${merchantId}:${referenceId}`,
  ]);
}
