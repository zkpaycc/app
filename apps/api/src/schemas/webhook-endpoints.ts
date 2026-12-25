import { z } from 'zod';
import { oneLine, uuid } from './text.js';

const change = {
  url: oneLine(2_048),
  types: z.array(oneLine(64)).nullable(),
  envelope_version: z.int(),
};

export const webhookEndpointCreate = z.strictObject({
  url: change.url,
  types: change.types.optional(),
  envelope_version: change.envelope_version.optional(),
});

export const webhookEndpointUpdate = webhookEndpointCreate
  .partial()
  .extend({ endpoint_id: uuid });

export const webhookEndpointDelete = z.strictObject({ endpoint_id: uuid });
