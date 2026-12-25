import { insertOwnerApiKey, type OwnerScope } from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import type { EntityManager } from 'typeorm';
import type { ApiKeyScope } from '../common/http.types.js';
import type { CreatedApiKeyDto } from '../openapi/account.dto.js';
import { generateApiKeyToken } from './api-key-token.js';

const MAX_PREFIX_TRIES = 3;

/** The answer is the only place that ever has the whole key. */
export async function createStoredApiKey(
  manager: EntityManager,
  scope: OwnerScope,
  key: {
    readonly name: string;
    readonly scopes: ApiKeyScope[];
    readonly testMode: boolean;
    readonly createdActionId: string;
  },
): Promise<CreatedApiKeyDto> {
  for (let tries = 0; tries < MAX_PREFIX_TRIES; tries += 1) {
    const { fullKey, prefix, secretHash } = generateApiKeyToken(key.testMode);
    const stored = await insertOwnerApiKey(manager, scope, { ...key, prefix, secretHash });
    if (stored !== null) {
      return {
        id: stored.id,
        name: key.name,
        key: fullKey,
        prefix,
        scopes: key.scopes,
        test_mode: key.testMode,
        created_at: formatUtcSeconds(stored.createdAt),
      };
    }
  }
  throw new Error(`${String(MAX_PREFIX_TRIES)} random key prefixes were all in use`);
}
