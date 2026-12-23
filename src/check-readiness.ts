import { createRedisClient, waitForWorkerHeartbeats } from '@app/db';
import { createLogger, isWorkerRole, WORKER_ROLES, type WorkerRole } from '@app/domain';

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_POLL_INTERVAL_MS = 3_000;

type Env = Readonly<Record<string, string | undefined>>;

function readFlag(args: readonly string[], name: string): string | undefined {
  const inline = args.find((arg) => arg.startsWith(`${name}=`));
  if (inline !== undefined) return inline.slice(name.length + 1);
  const position = args.indexOf(name);
  return position === -1 ? undefined : args[position + 1];
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  const value = Number.parseInt(raw ?? '', 10);
  return value > 0 ? value : fallback;
}

function parseRoles(raw: string): readonly WorkerRole[] {
  const roles = raw
    .split(',')
    .map((role) => role.trim())
    .filter(isWorkerRole);
  if (roles.length === 0) {
    throw new Error(
      `No valid worker roles in "${raw}". Expected a subset of: ${WORKER_ROLES.join(', ')}.`,
    );
  }
  return roles;
}

export async function checkWorkerReadiness(args: readonly string[], env: Env): Promise<boolean> {
  const logger = createLogger('check-readiness');
  const redisUrl = env['REDIS_URL']?.trim() ?? '';
  if (redisUrl.length === 0) {
    throw new Error('REDIS_URL is required for the check-readiness role.');
  }
  const expectedImageTag = readFlag(args, '--expected-tag') ?? env['IMAGE_DIGEST'] ?? 'dev-local';
  const roles = parseRoles(
    readFlag(args, '--roles') ?? env['CHECK_READINESS_ROLES'] ?? WORKER_ROLES.join(','),
  );
  const timeoutMs = parsePositiveInt(
    readFlag(args, '--timeout-ms') ?? env['CHECK_READINESS_TIMEOUT_MS'],
    DEFAULT_TIMEOUT_MS,
  );
  const pollIntervalMs = parsePositiveInt(
    readFlag(args, '--poll-ms') ?? env['CHECK_READINESS_POLL_MS'],
    DEFAULT_POLL_INTERVAL_MS,
  );
  const caCertPem = env['REDIS_TLS_CA_CERT']?.trim() ?? '';

  const redis = createRedisClient(redisUrl, caCertPem.length > 0 ? { caCertPem } : {});
  try {
    logger.info('check_readiness_start', { expected_tag: expectedImageTag, roles, timeout_ms: timeoutMs });
    const result = await waitForWorkerHeartbeats(redis, {
      roles,
      expectedImageTag,
      timeoutMs,
      pollIntervalMs,
    });
    if (!result.ok) {
      logger.error('check_readiness_failed', {
        expected_tag: expectedImageTag,
        ready_roles: result.readyRoles,
        missing_roles: result.missingRoles,
      });
      return false;
    }
    logger.info('check_readiness_passed', {
      expected_tag: expectedImageTag,
      ready_roles: result.readyRoles,
    });
    return true;
  } finally {
    await redis.quit().catch(() => {});
  }
}
