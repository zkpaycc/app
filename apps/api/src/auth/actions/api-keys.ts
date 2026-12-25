import { apiKeyCreate } from '../../schemas/api-keys.js';
import { ownerAction } from './action.js';

export const createApiKey = ownerAction(apiKeyCreate, (key) => ({
  title: 'create an API key',
  lines: [
    `Key name: ${key.name}`,
    `Scopes: ${key.scopes.join(', ')}`,
    `Mode: ${key.test_mode ? 'test' : 'live'}`,
  ],
  params: key,
}));
