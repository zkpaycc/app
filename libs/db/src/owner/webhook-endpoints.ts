import type { EntityManager } from 'typeorm';
import { WebhookEndpointEntity } from '../entities/index.js';
import type { OwnerScope } from './scope.js';

export async function listOwnerEndpoints(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<WebhookEndpointEntity[]> {
  return manager
    .getRepository(WebhookEndpointEntity)
    .createQueryBuilder('e')
    .where('e.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('e.deleted_at IS NULL')
    .orderBy('e.created_at', 'DESC')
    .getMany();
}

export async function getOwnerEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  endpointId: string,
): Promise<WebhookEndpointEntity | null> {
  return manager
    .getRepository(WebhookEndpointEntity)
    .createQueryBuilder('e')
    .where('e.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('e.id = :id', { id: endpointId })
    .andWhere('e.deleted_at IS NULL')
    .getOne();
}
