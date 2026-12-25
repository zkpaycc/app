import { getOwnerEndpoint, type OwnerScope, type WebhookEndpointEntity } from '@app/db';
import { notFound } from '../../common/refusals.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';
import {
  webhookEndpointCreate,
  webhookEndpointDelete,
  webhookEndpointUpdate,
} from '../../schemas/webhook-endpoints.js';
import { ownerAction } from './action.js';

export const createWebhookEndpoint = ownerAction(webhookEndpointCreate, ({ types, ...endpoint }) => ({
  title: 'add a webhook endpoint',
  lines: [
    `URL: ${endpoint.url}`,
    `Event types: ${listTypes(types)}`,
    `Envelope version: ${String(endpoint.envelope_version ?? 'current')}`,
  ],
  params: { ...endpoint, ...(types == null ? {} : { types }) },
}));

export const updateWebhookEndpoint = ownerAction(
  webhookEndpointUpdate,
  async (change, scope, runtime) => {
    await findEndpoint(change.endpoint_id, scope, runtime);
    return {
      title: 'change a webhook endpoint',
      lines: [
        `Endpoint id: ${change.endpoint_id}`,
        ...(change.url === undefined ? [] : [`New URL: ${change.url}`]),
        ...(change.types === undefined ? [] : [`New event types: ${listTypes(change.types)}`]),
        ...(change.envelope_version === undefined
          ? []
          : [`New envelope version: ${String(change.envelope_version)}`]),
      ],
      params: change,
    };
  },
);

export const deleteWebhookEndpoint = ownerAction(
  webhookEndpointDelete,
  async ({ endpoint_id: id }, scope, runtime) => {
    const { url } = await findEndpoint(id, scope, runtime);
    return {
      title: 'delete a webhook endpoint',
      lines: [`Endpoint id: ${id}`, `URL: ${url}`],
      params: { endpoint_id: id },
    };
  },
);

function listTypes(types: readonly string[] | null | undefined): string {
  return types?.join(', ') ?? 'all';
}

async function findEndpoint(
  id: string,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
): Promise<WebhookEndpointEntity> {
  const endpoint = await getOwnerEndpoint(dataSource.manager, scope, id);
  if (endpoint === null) throw notFound('Webhook endpoint', 'endpoint_id');
  return endpoint;
}
