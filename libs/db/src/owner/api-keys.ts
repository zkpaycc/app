import type { EntityManager } from 'typeorm';
import { ApiKeyEntity } from '../entities/index.js';
import { unwrapReturningRows } from '../query-utils.js';
import type { OwnerScope } from './scope.js';

export async function listOwnerApiKeys(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<ApiKeyEntity[]> {
  return manager.find(ApiKeyEntity, {
    where: { merchantId },
    order: { createdAt: 'DESC', id: 'DESC' },
  });
}

/** `null` when another key that works already has the prefix. */
export async function insertOwnerApiKey(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  key: Pick<
    ApiKeyEntity,
    'name' | 'prefix' | 'secretHash' | 'scopes' | 'testMode' | 'createdActionId'
  >,
): Promise<{ readonly id: string; readonly createdAt: Date } | null> {
  const [row] = await manager.query<{ id: string; createdAt: Date }[]>(
    `INSERT INTO api_keys (merchant_id, name, prefix, secret_hash, scopes, test_mode, created_action_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (prefix) WHERE revoked_at IS NULL DO NOTHING
     RETURNING id, created_at AS "createdAt"`,
    [merchantId, key.name, key.prefix, key.secretHash, key.scopes, key.testMode, key.createdActionId],
  );
  return row ?? null;
}

/** Revoking twice keeps the first time. `false` if the merchant has no such key. */
export async function revokeOwnerApiKey(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
): Promise<boolean> {
  const revoked = unwrapReturningRows(
    await manager.query(
      `UPDATE api_keys SET revoked_at = coalesce(revoked_at, now())
       WHERE merchant_id = $1 AND id = $2
       RETURNING id`,
      [merchantId, id],
    ),
  );
  return revoked.length > 0;
}
