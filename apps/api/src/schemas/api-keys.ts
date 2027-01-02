import { z } from 'zod';
import { API_KEY } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { oneLine } from './text.js';

const scopes = z
  .array(z.enum(['payments:read', 'payments:write']))
  .min(1)
  .transform((asked) => [...new Set(asked)].sort())
  .meta({
    description: 'What the key may do: `payments:read`, `payments:write` or both.',
    example: API_KEY.scopes,
  });

export const apiKeyCreate = z.strictObject({
  name: oneLine(64).meta({
    description: 'Your own name for the key, at most 64 characters.',
    example: API_KEY.name,
  }),
  scopes,
  livemode: z.boolean().meta({
    description: '`true` for a key that works with mainnets, `false` for one that works with testnets.',
    example: false,
  }),
});

export const createApiKeyBody = signedBy(apiKeyCreate).meta({ id: 'CreateApiKeyRequestDto' });
