import type { Redis } from 'ioredis';

const LUA_TOKEN_BUCKET = `
local key = KEYS[1]
local now_ms = tonumber(ARGV[1])
local rate_per_sec = tonumber(ARGV[2])
local burst = tonumber(ARGV[3])
local ttl_sec = tonumber(ARGV[4])

local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local last_ts = tonumber(data[2])

if tokens == nil or last_ts == nil then
  tokens = burst
  last_ts = now_ms
else
  local elapsed_sec = math.max(0, (now_ms - last_ts) / 1000.0)
  tokens = math.min(burst, tokens + elapsed_sec * rate_per_sec)
  last_ts = now_ms
end

if tokens >= 1.0 then
  tokens = tokens - 1.0
  redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(last_ts))
  redis.call('EXPIRE', key, ttl_sec)
  return 1
else
  redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', tostring(last_ts))
  redis.call('EXPIRE', key, ttl_sec)
  return 0
end
`;

export interface HostRateLimiterOptions {
  readonly redis?: Redis;
  readonly ratePerSec?: number;
  readonly burst?: number;
  readonly nowMsFn?: () => number;
}

interface LocalBucket {
  tokens: number;
  lastMs: number;
}

/**
 * Per-host outbound webhook rate limiter (`WH-02`, `D-173`):
 * 10 req/s with burst 20 via an atomic Redis Lua token bucket (auto-TTL 10s),
 * falling back seamlessly to an in-process per-host token bucket if Redis is unavailable.
 */
export class HostRateLimiter {
  private readonly redis: Redis | undefined;
  private readonly ratePerSec: number;
  private readonly burst: number;
  private readonly nowMsFn: () => number;
  private readonly localBuckets = new Map<string, LocalBucket>();

  constructor(options: HostRateLimiterOptions = {}) {
    this.redis = options.redis;
    this.ratePerSec = options.ratePerSec ?? 10;
    this.burst = options.burst ?? 20;
    this.nowMsFn = options.nowMsFn ?? (() => Date.now());
  }

  async tryConsume(host: string): Promise<boolean> {
    const normalized = host.trim().toLowerCase();
    const nowMs = this.nowMsFn();

    if (this.redis !== undefined) {
      try {
        const res = await this.redis.eval(
          LUA_TOKEN_BUCKET,
          1,
          `relay:host:${normalized}`,
          String(nowMs),
          String(this.ratePerSec),
          String(this.burst),
          '10',
        );
        return Number(res) === 1;
      } catch {
        // Fallback to in-process limiter when Redis is unavailable
      }
    }

    return this.tryConsumeLocal(normalized, nowMs);
  }

  private tryConsumeLocal(host: string, nowMs: number): boolean {
    const existing = this.localBuckets.get(host);
    let tokens = this.burst;
    if (existing !== undefined) {
      const elapsedSec = Math.max(0, (nowMs - existing.lastMs) / 1000);
      tokens = Math.min(this.burst, existing.tokens + elapsedSec * this.ratePerSec);
    }
    if (tokens >= 1) {
      this.localBuckets.set(host, { tokens: tokens - 1, lastMs: nowMs });
      return true;
    }
    this.localBuckets.set(host, { tokens, lastMs: nowMs });
    return false;
  }
}
