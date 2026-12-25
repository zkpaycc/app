import type { EntityManager } from 'typeorm';

export interface WalletMember {
  readonly walletId: string;
  readonly role: string;
  readonly verifiedChain: string | null;
  readonly merchantId: string;
  readonly displayName: string | null;
}

export async function findWalletMember(
  manager: EntityManager,
  { family, address }: { readonly family: string; readonly address: string },
): Promise<WalletMember | null> {
  const [member] = await manager.query<WalletMember[]>(
    `SELECT w.id AS "walletId", w.role, w.verified_chain AS "verifiedChain",
            m.id AS "merchantId", m.display_name AS "displayName"
     FROM merchant_wallets w
     JOIN merchants m ON m.id = w.merchant_id AND m.status = 'active'
     WHERE w.family = $1 AND w.address = $2 AND w.removed_at IS NULL`,
    [family, address],
  );
  return member ?? null;
}

export interface UsableApiKey {
  readonly id: string;
  readonly secretHash: Buffer;
  readonly scopes: string[];
  readonly testMode: boolean;
  readonly merchantId: string;
  readonly lastUsedAt: Date | null;
}

export async function findApiKeyByPrefix(
  manager: EntityManager,
  prefix: string,
): Promise<UsableApiKey | null> {
  const [key] = await manager.query<UsableApiKey[]>(
    `SELECT k.id, k.secret_hash AS "secretHash", k.scopes, k.test_mode AS "testMode",
            k.merchant_id AS "merchantId", k.last_used_at AS "lastUsedAt"
     FROM api_keys k
     JOIN merchants m ON m.id = k.merchant_id AND m.status = 'active'
     WHERE k.prefix = $1 AND k.revoked_at IS NULL`,
    [prefix],
  );
  return key ?? null;
}

/** At most once a minute for each key, so that a busy key does not write on every request. */
export async function recordApiKeyUse(manager: EntityManager, keyId: string): Promise<void> {
  await manager.query(
    `UPDATE api_keys SET last_used_at = now()
     WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
    [keyId],
  );
}
