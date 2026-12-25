import { z } from 'zod';
import { signedBy } from './actions.js';
import { oneLine } from './text.js';

const scopes = z
  .array(z.enum(['payments:read', 'payments:write']))
  .min(1)
  .transform((asked) => [...new Set(asked)].sort());

export const apiKeyCreate = z.strictObject({
  name: oneLine(64).meta({ description: 'What the key is for', example: 'Shop server' }),
  scopes,
  test_mode: z.boolean().meta({ description: '`true` for test networks, `false` for main networks' }),
});

export const createApiKeyBody = signedBy(apiKeyCreate).meta({ id: 'CreateApiKeyRequestDto' });
