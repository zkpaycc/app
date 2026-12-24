import type { PayerPaymentProjection, WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';

// -----------------------------------------------------------------------------
// 1. Atomic Fenced Distributed Leases (replaces `sweeper_leases`)
// -----------------------------------------------------------------------------

export interface RedisFencedLease {
  readonly key: string;
  readonly holder: string;
  readonly fence: bigint;
}

const ACQUIRE_LEASE_LUA = `
local leaseKey = KEYS[1]
local fenceKey = KEYS[2]
local holder = ARGV[1]
local ttlMs = tonumber(ARGV[2])

local current = redis.call('GET', leaseKey)
if not current then
  local fence = redis.call('INCR', fenceKey)
  redis.call('SET', leaseKey, holder .. ':' .. tostring(fence), 'PX', ttlMs)
  return {1, tostring(fence)}
end

local sep = string.find(current, ':', 1, true)
local curHolder = sep and string.sub(current, 1, sep - 1) or current
local curFence = sep and string.sub(current, sep + 1) or '1'

if curHolder == holder then
  redis.call('PEXPIRE', leaseKey, ttlMs)
  return {1, curFence}
end

return {0, curFence}
`;

const RELEASE_LEASE_LUA = `
local leaseKey = KEYS[1]
local expected = ARGV[1]
if redis.call('GET', leaseKey) == expected then
  redis.call('DEL', leaseKey)
  return 1
end
return 0
`;

export async function acquireOrRenewRedisLease(
  redis: Redis,
  leaseScope: string,
  holder: string,
  ttlMs = 30_000,
): Promise<RedisFencedLease | null> {
  const leaseKey = `zkpay:lease:${leaseScope}`;
  const fenceKey = `zkpay:lease:fence:${leaseScope}`;
  const res = (await redis.eval(
    ACQUIRE_LEASE_LUA,
    2,
    leaseKey,
    fenceKey,
    holder,
    String(ttlMs),
  )) as [number, string];
  if (res[0] !== 1) return null;
  return {
    key: leaseScope,
    holder,
    fence: BigInt(res[1]),
  };
}

export async function releaseRedisLease(
  redis: Redis,
  lease: RedisFencedLease,
): Promise<void> {
  await redis
    .eval(
      RELEASE_LEASE_LUA,
      1,
      `zkpay:lease:${lease.key}`,
      `${lease.holder}:${lease.fence.toString(10)}`,
    )
    .catch(() => {});
}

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
// 3. Payer Projection Cache (powers 44k ops/s `GET /v2/payments/:key` + ETag 304)
// -----------------------------------------------------------------------------

export interface CachedPayerProjection {
  readonly stateVersion: number;
  readonly projection: PayerPaymentProjection;
}

export const PROJECTION_CACHE_TTL_SECONDS = 300;

export async function getCachedPayerProjection(
  redis: Redis,
  digestHex: string,
): Promise<CachedPayerProjection | null> {
  try {
    const raw = await redis.get(`zkpay:proj:${digestHex}`);
    if (raw === null) return null;
    return JSON.parse(raw) as CachedPayerProjection;
  } catch {
    return null;
  }
}

export async function setCachedPayerProjection(
  redis: Redis,
  digestHex: string,
  stateVersion: number,
  projection: PayerPaymentProjection,
  ttlSeconds = PROJECTION_CACHE_TTL_SECONDS,
): Promise<void> {
  await redis.set(
    `zkpay:proj:${digestHex}`,
    JSON.stringify({ stateVersion, projection }),
    'EX',
    ttlSeconds,
  );
}

export async function invalidateCachedPayerProjection(
  redis: Redis,
  digestHex: string,
): Promise<void> {
  await redis.del(`zkpay:proj:${digestHex}`).catch(() => {});
}

// -----------------------------------------------------------------------------
// 4. Asset Sweep Policy Cache (replaces `asset_policies` table)
// -----------------------------------------------------------------------------

export interface CachedAssetPolicy {
  readonly network: string;
  readonly asset: string;
  readonly minAmount: string;
  readonly sweepThreshold: string;
  readonly inputs: Record<string, unknown>;
  readonly computedAt: string;
}

export const ASSET_POLICY_TTL_SECONDS = 86_400; // 24 h

export async function getCachedAssetPolicy(
  redis: Redis | undefined,
  network: string,
  asset: string,
): Promise<CachedAssetPolicy | null> {
  if (redis === undefined) return null;
  try {
    const raw = await redis.get(`zkpay:policy:${network}:${asset}`);
    if (raw === null) return null;
    return JSON.parse(raw) as CachedAssetPolicy;
  } catch {
    return null;
  }
}

export async function setCachedAssetPolicy(
  redis: Redis,
  policy: CachedAssetPolicy,
  ttlSeconds = ASSET_POLICY_TTL_SECONDS,
): Promise<void> {
  await redis.set(
    `zkpay:policy:${policy.network}:${policy.asset}`,
    JSON.stringify(policy),
    'EX',
    ttlSeconds,
  );
}

// -----------------------------------------------------------------------------
// 5. Idempotency Keys in Redis (replaces `idempotency_keys` Postgres table)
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
