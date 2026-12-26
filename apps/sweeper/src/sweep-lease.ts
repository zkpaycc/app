import type { Redis } from 'ioredis';

const LIFETIME_MS = 30_000;

const TAKE_OR_RENEW = `
local holder = redis.call('GET', KEYS[1])
if holder and holder ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[1], 'PX', ARGV[2])
return 1`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then redis.call('DEL', KEYS[1]) end`;

export class SweepLease {
  private readonly key: string;
  private heldUntil = 0;

  constructor(
    private readonly redis: Redis,
    network: string,
    private readonly holder: string,
  ) {
    this.key = `zkpay:lease:sweeper:${network}`;
  }

  /** Counts from before we ask, so that we never believe to have it longer than Valkey does. */
  async renew(): Promise<boolean> {
    const askedAt = performance.now();
    const taken = await this.redis.eval(TAKE_OR_RENEW, 1, this.key, this.holder, LIFETIME_MS);
    this.heldUntil = taken === 1 ? askedAt + LIFETIME_MS : 0;
    return this.isHeld;
  }

  /** Does not ask Valkey, so that it can be checked right before every signature. */
  get isHeld(): boolean {
    return performance.now() < this.heldUntil;
  }

  async release(): Promise<void> {
    this.heldUntil = 0;
    await this.redis.eval(RELEASE, 1, this.key, this.holder);
  }
}
