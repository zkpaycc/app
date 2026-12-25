import type { WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';

// -----------------------------------------------------------------------------
// 2. Process Heartbeats (replaces `process_heartbeats` 5s Postgres writes)
// -----------------------------------------------------------------------------

export interface ProcessHeartbeatRecord {
  readonly role: WorkerRole;
  readonly instanceId: string;
  readonly imageDigest: string;
  readonly ready: boolean;
  readonly at: string;
}

export async function writeRedisProcessHeartbeat(
  redis: Redis,
  input: {
    readonly role: WorkerRole;
    readonly instanceId: string;
    readonly imageDigest: string;
    readonly ready: boolean;
  },
  ttlSeconds = 20,
): Promise<void> {
  const record: ProcessHeartbeatRecord = {
    ...input,
    at: new Date().toISOString(),
  };
  await redis.set(
    `zkpay:heartbeat:${input.role}:${input.instanceId}`,
    JSON.stringify(record),
    'EX',
    ttlSeconds,
  );
}

export async function readRedisProcessHeartbeats(
  redis: Redis,
  role?: WorkerRole,
): Promise<ProcessHeartbeatRecord[]> {
  const pattern = role !== undefined ? `zkpay:heartbeat:${role}:*` : 'zkpay:heartbeat:*';
  const keys = await redis.keys(pattern);
  if (keys.length === 0) return [];
  const raw = await redis.mget(...keys);
  const out: ProcessHeartbeatRecord[] = [];
  for (const item of raw) {
    if (item === null) continue;
    try {
      out.push(JSON.parse(item) as ProcessHeartbeatRecord);
    } catch {
      // ignore malformed entry
    }
  }
  return out;
}

export interface WaitForWorkerHeartbeatsOptions {
  readonly roles: readonly WorkerRole[];
  readonly expectedImageTag: string;
  readonly timeoutMs?: number;
  readonly pollIntervalMs?: number;
  readonly maxStaleMs?: number;
  readonly nowFn?: () => number;
}

export interface WorkerHeartbeatCheckResult {
  readonly ok: boolean;
  readonly readyRoles: readonly WorkerRole[];
  readonly missingRoles: readonly WorkerRole[];
  readonly observed: readonly ProcessHeartbeatRecord[];
}

export async function waitForWorkerHeartbeats(
  redis: Redis,
  options: WaitForWorkerHeartbeatsOptions,
): Promise<WorkerHeartbeatCheckResult> {
  const timeoutMs = options.timeoutMs ?? 300_000;
  const pollIntervalMs = options.pollIntervalMs ?? 3_000;
  const maxStaleMs = options.maxStaleMs ?? 30_000;
  const nowFn = options.nowFn ?? (() => Date.now());
  const deadline = nowFn() + timeoutMs;

  for (;;) {
    const observed = await readRedisProcessHeartbeats(redis);
    const nowMs = nowFn();
    const freshReady = new Set<WorkerRole>();
    for (const hb of observed) {
      const ts = Date.parse(hb.at);
      if (
        hb.ready &&
        hb.imageDigest === options.expectedImageTag &&
        Number.isFinite(ts) &&
        nowMs - ts <= maxStaleMs
      ) {
        freshReady.add(hb.role);
      }
    }

    const readyRoles = options.roles.filter((r) => freshReady.has(r));
    const missingRoles = options.roles.filter((r) => !freshReady.has(r));
    if (missingRoles.length === 0) {
      return { ok: true, readyRoles, missingRoles, observed };
    }

    const remaining = deadline - nowFn();
    if (remaining <= 0) {
      return { ok: false, readyRoles, missingRoles, observed };
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, Math.min(pollIntervalMs, remaining));
    });
  }
}

// -----------------------------------------------------------------------------
// 4. Idempotency Keys in Redis (replaces `idempotency_keys` Postgres table)
// -----------------------------------------------------------------------------

export type RedisIdempotencyAcquireResult =
  | { readonly kind: 'acquired' }
  | { readonly kind: 'replay'; readonly statusCode: number; readonly response: unknown }
  | { readonly kind: 'conflict'; readonly reason: 'mismatch' | 'in_progress' };

const ACQUIRE_IDEM_LUA = `
local k = KEYS[1]
local reqHash = ARGV[1]
local lockTtlMs = tonumber(ARGV[2])

local existing = redis.call('GET', k)
if not existing then
  local payload = cjson.encode({ state = 'locked', requestHash = reqHash })
  redis.call('SET', k, payload, 'PX', lockTtlMs)
  return {'acquired'}
end

local parsed = cjson.decode(existing)
if parsed.requestHash ~= reqHash then
  return {'conflict', 'mismatch'}
end

if parsed.state == 'done' then
  return {'replay', tostring(parsed.statusCode), parsed.responseJson}
end

return {'conflict', 'in_progress'}
`;

export async function acquireRedisIdempotency(
  redis: Redis,
  scope: string,
  key: string,
  requestHashHex: string,
  lockTtlMs = 5 * 60 * 1000,
): Promise<RedisIdempotencyAcquireResult> {
  const redisKey = `zkpay:idem:${scope}:${key}`;
  const res = (await redis.eval(
    ACQUIRE_IDEM_LUA,
    1,
    redisKey,
    requestHashHex,
    String(lockTtlMs),
  )) as string[];

  if (res[0] === 'acquired') {
    return { kind: 'acquired' };
  }
  if (res[0] === 'replay') {
    const statusCode = Number.parseInt(res[1] ?? '200', 10);
    const response: unknown = res[2] !== undefined ? JSON.parse(res[2]) : null;
    return { kind: 'replay', statusCode, response };
  }
  return {
    kind: 'conflict',
    reason: res[1] === 'in_progress' ? 'in_progress' : 'mismatch',
  };
}

export async function persistRedisIdempotency(
  redis: Redis,
  scope: string,
  key: string,
  requestHashHex: string,
  statusCode: number,
  response: unknown,
  retentionSeconds = 86_400,
): Promise<void> {
  const redisKey = `zkpay:idem:${scope}:${key}`;
  await redis
    .set(
      redisKey,
      JSON.stringify({
        state: 'done',
        requestHash: requestHashHex,
        statusCode,
        responseJson: JSON.stringify(response ?? null),
      }),
      'EX',
      retentionSeconds,
    )
    .catch(() => {});
}

export async function releaseRedisIdempotency(
  redis: Redis,
  scope: string,
  key: string,
): Promise<void> {
  await redis.del(`zkpay:idem:${scope}:${key}`).catch(() => {});
}
