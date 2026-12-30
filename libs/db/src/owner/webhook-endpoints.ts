import { IsNull, type EntityManager } from 'typeorm';
import { WebhookEndpointEntity } from '../entities/index.js';
import { closeDeliveries, openPing, pingReceiverOf, type Ping } from '../webhook-deliveries.js';
import { lockOwnerMerchant } from './merchant.js';
import type { OwnerScope } from './scope.js';

const MAX_ENDPOINTS = 20;

export interface EndpointChange {
  readonly url?: string | undefined;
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

export async function updateOwnerEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
  { url, types }: EndpointChange,
): Promise<WebhookEndpointEntity | null> {
  const qb = manager
    .createQueryBuilder()
    .update(WebhookEndpointEntity)
    .where('id = :id AND merchant_id = :merchantId AND deleted_at IS NULL')
    .setParameters({ id, merchantId: scope.merchantId });
  if (url === undefined) {
    qb.set({
      ...(types === undefined ? {} : { types }),
      updatedAt: () => 'now()',
    });
  } else if (types === undefined) {
    qb.set({
      pendingUrl: () => 'nullif(:url, url)',
      pendingTypes: null,
      pendingTypesSet: false,
      updatedAt: () => 'now()',
    }).setParameter('url', url);
  } else {
    qb.set({
      types: () => 'CASE WHEN url = :url THEN :types::text[] ELSE types END',
      pendingUrl: () => 'nullif(:url, url)',
      pendingTypes: () => 'CASE WHEN url <> :url THEN :types::text[] ELSE NULL END',
      pendingTypesSet: () => '(url <> :url)',
      updatedAt: () => 'now()',
    }).setParameters({ url, types });
  }
  await qb.execute();
  return getOwnerEndpoint(manager, scope, id);
}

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
    { deletedAt: () => 'now()', updatedAt: () => 'now()' },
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

export async function clearPendingEndpointUrl(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
  url: string,
): Promise<void> {
  await manager.query(
    `UPDATE webhook_endpoints
     SET pending_url = NULL, pending_types = NULL, pending_types_set = false, updated_at = now()
     WHERE id = $1 AND merchant_id = $2 AND pending_url = $3 AND deleted_at IS NULL`,
    [id, merchantId, url],
  );
  await closeDeliveries(manager, [pingReceiverOf(id)]);
}
