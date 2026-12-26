import { parseArgs } from 'node:util';
import { createRedisClient, waitForWorkerHeartbeats } from '@app/db';
import {
  WORKER_ROLES,
  createLogger,
  isWorkerRole,
  parseReadinessConfig,
  type WorkerRole,
} from '@app/domain';

type Env = Readonly<Record<string, string | undefined>>;

export async function checkWorkerReadiness(args: readonly string[], env: Env): Promise<boolean> {
  const { REDIS_URL, REDIS_TLS_CA_CERT, IMAGE_TAG } = parseReadinessConfig(env);
  const { values: flags } = parseArgs({
    args: [...args],
    options: {
      'expected-tag': { type: 'string', default: IMAGE_TAG },
      roles: { type: 'string', default: WORKER_ROLES.join(',') },
      'timeout-ms': { type: 'string', default: '300000' },
      'poll-ms': { type: 'string', default: '3000' },
    },
  });
  const expectedImageTag = flags['expected-tag'];
  const roles = parseRoles(flags.roles);
  const timeoutMs = parseMilliseconds('--timeout-ms', flags['timeout-ms']);
  const pollIntervalMs = parseMilliseconds('--poll-ms', flags['poll-ms']);

  const logger = createLogger('check-readiness');
  const redis = createRedisClient(REDIS_URL, { caCertPem: REDIS_TLS_CA_CERT });
  redis.on('error', (error) => {
    logger.warn('redis_connection_failed', { error });
  });
  try {
    logger.info('check_readiness_start', {
      expected_tag: expectedImageTag,
      roles,
      timeout_ms: timeoutMs,
    });
    const { ok, readyRoles, missingRoles, error } = await waitForWorkerHeartbeats(redis, {
      roles,
      expectedImageTag,
      timeoutMs,
      pollIntervalMs,
    });
    const result = {
      expected_tag: expectedImageTag,
      ready_roles: readyRoles,
      missing_roles: missingRoles,
    };
    if (ok) logger.info('check_readiness_passed', result);
    else logger.error('check_readiness_failed', { ...result, error });
    return ok;
  } finally {
    await redis.quit().catch(() => {});
  }
}

function parseRoles(raw: string): readonly WorkerRole[] {
  const roles = raw.split(',').map((role) => role.trim());
  if (!roles.every(isWorkerRole)) {
    throw new Error(`--roles takes some of ${WORKER_ROLES.join(', ')}, not "${raw}"`);
  }
  return roles;
}

function parseMilliseconds(flag: string, raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${flag} takes a whole number of milliseconds, not "${raw}"`);
  }
  return value;
}
