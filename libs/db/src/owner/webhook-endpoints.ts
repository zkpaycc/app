import { IsNull, type EntityManager } from 'typeorm';
import { WebhookEndpointEntity } from '../entities/index.js';
import { closeDeliveries, openPing, pingReceiverOf, type Ping } from '../webhook-deliveries.js';
import { lockOwnerMerchant } from './merchant.js';
import type { OwnerScope } from './scope.js';

const MAX_ENDPOINTS = 20;

export interface EndpointChange {
  readonly url?: string | undefined;
  /** `null` for every type. */
  readonly types?: string[] | null | undefined;
}

export async function listOwnerEndpoints(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<WebhookEndpointEntity[]> {
  return manager.find(WebhookEndpointEntity, {
    where: { merchantId, deletedAt: IsNull() },
    order: { createdAt: 'DESC' },
  });
}

export async function getOwnerEndpoint(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
): Promise<WebhookEndpointEntity | null> {
  return manager.findOneBy(WebhookEndpointEntity, { id, merchantId, deletedAt: IsNull() });
}

/** `null` when the merchant has too many already. */
export async function insertOwnerEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  { url, types }: Pick<WebhookEndpointEntity, 'url' | 'types'>,
): Promise<WebhookEndpointEntity | null> {
  const { merchantId } = scope;
  await lockOwnerMerchant(manager, scope);
  const count = await manager.countBy(WebhookEndpointEntity, { merchantId, deletedAt: IsNull() });
  if (count >= MAX_ENDPOINTS) return null;
  return manager.save(WebhookEndpointEntity, { merchantId, url, types, status: 'verifying' });
}

/** A new URL is only `pendingUrl` until it answers a ping. */
export async function updateOwnerEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
  { url, types }: EndpointChange,
): Promise<WebhookEndpointEntity | null> {
  await manager
    .createQueryBuilder()
    .update(WebhookEndpointEntity)
    .set({
      ...(url === undefined ? {} : { pendingUrl: () => 'nullif(:url, url)' }),
      ...(types === undefined ? {} : { types }),
      updatedAt: () => 'now()',
    })
    .where('id = :id AND merchant_id = :merchantId AND deleted_at IS NULL')
    .setParameters({ id, merchantId: scope.merchantId, url })
    .execute();
  return getOwnerEndpoint(manager, scope, id);
}

/** Belongs in a transaction. */
export async function pingOwnerEndpoint(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
): Promise<Ping | null> {
  const endpoint = await manager.findOne(WebhookEndpointEntity, {
    where: { id, merchantId, deletedAt: IsNull() },
    lock: { mode: 'pessimistic_read' },
  });
  return endpoint === null ? null : openPing(manager, endpoint, endpoint.url);
}

/** Belongs in a transaction. */
export async function deleteOwnerEndpoint(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
  condition: Partial<Pick<WebhookEndpointEntity, 'status'>> = {},
): Promise<boolean> {
  const { affected } = await manager.update(
    WebhookEndpointEntity,
    { ...condition, id, merchantId, deletedAt: IsNull() },
    { deletedAt: () => 'now()', status: 'disabled', updatedAt: () => 'now()' },
  );
  if (affected !== 1) return false;
  await closeDeliveries(manager, [id, pingReceiverOf(id)]);
  return true;
}

export async function deleteUnverifiedEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<void> {
  await deleteOwnerEndpoint(manager, scope, id, { status: 'verifying' });
}

/** Clears a pending URL whose registration ping failed or timed out, and closes its ping delivery. */
export async function clearPendingEndpointUrl(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
  url: string,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints SET pending_url = NULL, updated_at = now()
     WHERE id = $1 AND merchant_id = $2 AND pending_url = $3 AND deleted_at IS NULL`,
    [id, merchantId, url],
  );
  await closeDeliveries(manager, [pingReceiverOf(id)]);
}
