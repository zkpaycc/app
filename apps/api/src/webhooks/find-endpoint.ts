import { getOwnerEndpoint, type OwnerScope, type WebhookEndpointEntity } from '@app/db';
import { notFound } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export async function findEndpoint(
  id: string,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
  param?: string,
): Promise<WebhookEndpointEntity> {
  const endpoint = await getOwnerEndpoint(dataSource.manager, scope, id);
  if (endpoint === null) throw notFound('Webhook endpoint', param);
  return endpoint;
}
