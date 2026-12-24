import type { PayerPaymentProjection, WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';

// -----------------------------------------------------------------------------
// 1. Atomic Fenced Distributed Leases (replaces `monitor_leases` + `sweeper_leases`)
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

export async function assertRedisLeaseFence(
  redis: Redis,
  lease: RedisFencedLease,
): Promise<void> {
  const current = await redis.get(`zkpay:lease:${lease.key}`);
  const expected = `${lease.holder}:${lease.fence.toString(10)}`;
  if (current !== expected) {
    throw new Error(
      `Redis lease fence lost for ${lease.key} (holder=${lease.holder}, fence=${lease.fence.toString(10)})`,
    );
  }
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
// 3. Checkout Activity TTL (replaces `payments.last_checkout_activity_at` UPDATEs)
// -----------------------------------------------------------------------------

export const CHECKOUT_ACTIVITY_TTL_SECONDS = 1_800; // 30 min (`D-40`)

export async function touchCheckoutActivity(
  redis: Redis,
  digestHex: string,
  ttlSeconds = CHECKOUT_ACTIVITY_TTL_SECONDS,
): Promise<void> {
  await redis.set(`zkpay:checkout:active:${digestHex}`, String(Date.now()), 'EX', ttlSeconds);
}

export async function getCheckoutActivityAt(
  redis: Redis | undefined,
  digestHex: string,
): Promise<Date | null> {
  if (redis === undefined) return null;
  try {
    const val = await redis.get(`zkpay:checkout:active:${digestHex}`);
    if (val === null) return null;
    const ms = Number.parseInt(val, 10);
    return Number.isFinite(ms) ? new Date(ms) : null;
  } catch {
    return null;
  }
}

// -----------------------------------------------------------------------------
// 4. Payer Projection Cache (powers 44k ops/s `GET /v2/payments/:key` + ETag 304)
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
// 5. Asset Sweep Policy Cache (replaces `asset_policies` table)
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
// 6. Monitor Reorg Ring & Last Final Block (replaces `monitor_blocks`)
// -----------------------------------------------------------------------------

// Change the names of these keys together with what they hold. After a rollback the older release
// reads its own keys again, and cannot read a newer format.

export interface MonitorRingBlock {
  readonly number: string;
  readonly hash: string;
  readonly parentHash: string;
}

export type MonitorFinalBlock = Pick<MonitorRingBlock, 'number' | 'hash'>;

/** Covers the blocks between the final head and the tip on the slowest network, Base (`safe`). */
const MONITOR_RING_SIZE = 1_024;

export async function recordMonitorRingBlock(
  redis: Redis,
  network: string,
  block: MonitorRingBlock,
): Promise<void> {
  const ringKey = `zkpay:monitor:ring:${network}`;
  const orderKey = `zkpay:monitor:ring:ord:${network}`;
  const score = Number(block.number);
  const pipe = redis.pipeline();
  pipe.hset(ringKey, block.number, JSON.stringify(block));
  pipe.zadd(orderKey, score, block.number);
  pipe.zcard(orderKey);
  const res = await pipe.exec();
  const count = Number(res?.[2]?.[1] ?? 0);
  if (count > MONITOR_RING_SIZE) {
    const evictCount = count - MONITOR_RING_SIZE;
    const oldNums = await redis.zrange(orderKey, 0, evictCount - 1);
    if (oldNums.length > 0) {
      const p2 = redis.pipeline();
      p2.hdel(ringKey, ...oldNums);
      p2.zrem(orderKey, ...oldNums);
      await p2.exec();
    }
  }
}

/** Lists the recorded blocks of `[from..to]`, lowest first. */
export async function listMonitorRingBlocks(
  redis: Redis,
  network: string,
  from: bigint,
  to: bigint,
): Promise<MonitorRingBlock[]> {
  const numbers = await redis.zrangebyscore(
    `zkpay:monitor:ring:ord:${network}`,
    from.toString(10),
    to.toString(10),
  );
  if (numbers.length === 0) return [];
  const blocks = await redis.hmget(`zkpay:monitor:ring:${network}`, ...numbers);
  return blocks.filter((raw) => raw !== null).map((raw) => JSON.parse(raw) as MonitorRingBlock);
}

export async function pruneMonitorRingAbove(
  redis: Redis,
  network: string,
  ancestorHeight: bigint,
): Promise<number> {
  const ringKey = `zkpay:monitor:ring:${network}`;
  const orderKey = `zkpay:monitor:ring:ord:${network}`;
  const above = await redis.zrangebyscore(orderKey, `(${ancestorHeight.toString(10)}`, '+inf');
  if (above.length === 0) return 0;
  const pipe = redis.pipeline();
  pipe.hdel(ringKey, ...above);
  pipe.zrem(orderKey, ...above);
  await pipe.exec();
  return above.length;
}

export async function getMonitorFinalBlock(
  redis: Redis,
  network: string,
): Promise<MonitorFinalBlock | null> {
  const raw = await redis.get(`zkpay:monitor:final:${network}`);
  return raw === null ? null : (JSON.parse(raw) as MonitorFinalBlock);
}

export async function setMonitorFinalBlock(
  redis: Redis,
  network: string,
  block: MonitorFinalBlock,
): Promise<void> {
  await redis.set(`zkpay:monitor:final:${network}`, JSON.stringify(block));
}

// -----------------------------------------------------------------------------
// 7. Idempotency Keys in Redis (replaces `idempotency_keys` Postgres table)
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

// -----------------------------------------------------------------------------
// 8. Prefund Status & Daily Spend Caps in Redis (replaces `prefund_requests`)
// -----------------------------------------------------------------------------

export interface RedisPrefundStatus {
  readonly status: 'queued' | 'in_flight' | 'done' | 'not_needed' | 'budget_exceeded' | 'failed';
  readonly reason: string;
  readonly requestId: string;
  readonly txHash?: string;
  readonly cost?: string;
  readonly updatedAt: string;
}

export async function getPrefundStatus(
  redis: Redis,
  digestHex: string,
  reason: string,
): Promise<RedisPrefundStatus | null> {
  const raw = await redis.get(`zkpay:prefund:st:${digestHex}:${reason}`);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as RedisPrefundStatus;
  } catch {
    return null;
  }
}

export async function setPrefundStatus(
  redis: Redis,
  digestHex: string,
  status: RedisPrefundStatus,
  ttlSeconds = 7 * 86_400,
): Promise<void> {
  await redis.set(
    `zkpay:prefund:st:${digestHex}:${status.reason}`,
    JSON.stringify(status),
    'EX',
    ttlSeconds,
  );
}

const RESERVE_PREFUND_BUDGET_LUA = `
local globalKey = KEYS[1]
local merchantKey = KEYS[2]
local cost = tonumber(ARGV[1])
local globalCap = tonumber(ARGV[2])
local merchantCap = tonumber(ARGV[3])
local ttlSec = tonumber(ARGV[4])

local curGlobal = tonumber(redis.call('GET', globalKey) or '0')
local curMerchant = tonumber(redis.call('GET', merchantKey) or '0')

if (curGlobal + cost > globalCap) or (curMerchant + cost > merchantCap) then
  return 0
end

redis.call('INCRBY', globalKey, cost)
redis.call('EXPIRE', globalKey, ttlSec)
redis.call('INCRBY', merchantKey, cost)
redis.call('EXPIRE', merchantKey, ttlSec)
return 1
`;

function utcDaySlug(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function reservePrefundBudget(
  redis: Redis,
  params: {
    readonly network: string;
    readonly merchantId: string;
    readonly costLamports: bigint;
    readonly globalDailyCapLamports: bigint;
    readonly perMerchantDailyCapLamports: bigint;
    readonly now?: Date;
  },
): Promise<boolean> {
  const day = utcDaySlug(params.now);
  const globalKey = `zkpay:prefund:spend:g:${params.network}:${day}`;
  const merchantKey = `zkpay:prefund:spend:m:${params.network}:${params.merchantId}:${day}`;
  const ok = (await redis.eval(
    RESERVE_PREFUND_BUDGET_LUA,
    2,
    globalKey,
    merchantKey,
    params.costLamports.toString(10),
    params.globalDailyCapLamports.toString(10),
    params.perMerchantDailyCapLamports.toString(10),
    String(48 * 3600),
  )) as number;
  return ok === 1;
}

export async function refundPrefundBudget(
  redis: Redis,
  params: {
    readonly network: string;
    readonly merchantId: string;
    readonly costLamports: bigint;
    readonly now?: Date;
  },
): Promise<void> {
  const day = utcDaySlug(params.now);
  const globalKey = `zkpay:prefund:spend:g:${params.network}:${day}`;
  const merchantKey = `zkpay:prefund:spend:m:${params.network}:${params.merchantId}:${day}`;
  const pipe = redis.pipeline();
  pipe.decrby(globalKey, Number(params.costLamports));
  pipe.decrby(merchantKey, Number(params.costLamports));
  await pipe.exec().catch(() => {});
}
