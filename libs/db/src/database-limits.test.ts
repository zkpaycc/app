import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DATABASE_LIMITS } from './database-limits.js';

const POSTGRES_MAX_CONNECTIONS = 100;
const RESERVED_FOR_SUPERUSERS = 3;
const LISTENER = 1;
const VERSIONS_DURING_A_DEPLOY = 2;

function mostApiInstances(): number {
  const variables = readFileSync(
    new URL('../../../terraform/live/variables.tf', import.meta.url),
    'utf8',
  );
  const [, instances] = /variable "api_max_instances" \{[^}]*default\s*=\s*(\d+)/.exec(variables) ?? [];
  return Number(instances);
}

describe('DATABASE_LIMITS', () => {
  it('lets every process connect at the same time, also during a deploy', () => {
    const { api, worker, migrate } = DATABASE_LIMITS;
    const monitors = VERSIONS_DURING_A_DEPLOY * worker.connections;
    const workers = VERSIONS_DURING_A_DEPLOY * (worker.connections + LISTENER);

    expect(
      mostApiInstances() * api.connections + monitors + workers + migrate.connections,
    ).toBeLessThanOrEqual(POSTGRES_MAX_CONNECTIONS - RESERVED_FOR_SUPERUSERS);
  });
});
