import { KNOWN_EVENT_TYPES } from '@app/domain';
import { z } from 'zod';
import { WEBHOOK_ENDPOINT } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { oneLine, uuid } from './text.js';

const url = oneLine(2_048).meta({
  description: 'The URL that your events go to. It has to start with `https://` and name a public server.',
  example: WEBHOOK_ENDPOINT.url,
});

const types = z
  .array(z.enum(KNOWN_EVENT_TYPES))
  .min(1)
  .refine((asked) => new Set(asked).size === asked.length, 'must not name a type twice')
  .transform((asked) => asked.toSorted())
  .nullable()
  .meta({
    description: 'The event types that the endpoint gets, or `null` for all of them.',
    example: WEBHOOK_ENDPOINT.types,
  });

export const webhookEndpointCreate = z.strictObject({ url, types: types.default(null) });

const webhookEndpointChange = z.strictObject({ url: url.optional(), types: types.optional() });

export const webhookEndpointUpdate = webhookEndpointChange.extend({ endpoint_id: uuid });

export const webhookEndpointDelete = z.strictObject({ endpoint_id: uuid });

export const createWebhookEndpointBody = signedBy(webhookEndpointCreate).meta({
  id: 'CreateWebhookEndpointRequestDto',
});

export const changeWebhookEndpointBody = signedBy(webhookEndpointChange).meta({
  id: 'ChangeWebhookEndpointRequestDto',
});
