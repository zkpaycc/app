import { KNOWN_EVENT_TYPES } from '@app/domain';
import { z } from 'zod';
import { signedBy } from './actions.js';
import { oneLine, uuid } from './text.js';

const url = oneLine(2_048).meta({
  description: 'Where your events go. It starts with `https://` and names a server that is public',
  example: 'https://shop.example/webhooks/zkpay',
});

const types = z
  .array(z.enum(KNOWN_EVENT_TYPES))
  .min(1)
  .refine((asked) => new Set(asked).size === asked.length, 'must not name a type twice')
  .transform((asked) => asked.toSorted())
  .nullable()
  .meta({ description: 'The events that you want, or `null` for all of them' });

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
