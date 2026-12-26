import {
  webhookEndpointCreate,
  webhookEndpointDelete,
  webhookEndpointUpdate,
} from '../../schemas/webhook-endpoints.js';
import { findEndpoint } from '../../webhooks/find-endpoint.js';
import { ownerAction } from './action.js';

export const createWebhookEndpoint = ownerAction(webhookEndpointCreate, (endpoint) => ({
  title: 'add a webhook endpoint',
  lines: [`URL: ${endpoint.url}`, `Event types: ${listTypes(endpoint.types)}`],
  params: endpoint,
}));

export const updateWebhookEndpoint = ownerAction(
  webhookEndpointUpdate,
  async (change, scope, runtime) => {
    const { endpoint_id: id, url, types } = change;
    await findEndpoint(id, scope, runtime, 'endpoint_id');
    return {
      title: 'change a webhook endpoint',
      lines: [
        `Endpoint id: ${id}`,
        ...(url === undefined ? [] : [`New URL: ${url}`]),
        ...(types === undefined ? [] : [`New event types: ${listTypes(types)}`]),
      ],
      params: change,
    };
  },
);

export const deleteWebhookEndpoint = ownerAction(
  webhookEndpointDelete,
  async ({ endpoint_id: id }, scope, runtime) => {
    const { url } = await findEndpoint(id, scope, runtime, 'endpoint_id');
    return {
      title: 'delete a webhook endpoint',
      lines: [`Endpoint id: ${id}`, `URL: ${url}`],
      params: { endpoint_id: id },
    };
  },
);

function listTypes(types: readonly string[] | null): string {
  return types?.join(', ') ?? 'all';
}
