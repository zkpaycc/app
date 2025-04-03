import { InjectRedis } from '@nestjs-modules/ioredis';
import { Injectable, Logger } from '@nestjs/common';
import Redis from 'ioredis';
import { performance } from 'perf_hooks';

type RedisMutexOptions = {
  retryDelayMs?: number; // Delay between retry attempts (default: 250ms)
  lockTimeoutMs?: number; // Auto-release timeout if not released (default: 5s)
  acquireTimeoutMs?: number; // Max time to spend trying to acquire (default: 5s)
  maxRetries?: number; // Max retry attempts before failing
};

@Injectable()
export class RedisMutex {
  private readonly logger = new Logger(RedisMutex.name);

  private static readonly LOCK_KEY_PREFIX = 'mutex:lock:';
  private readonly client: Redis;

  constructor(@InjectRedis() redis: Redis) {
    this.client = redis.duplicate(); // Use dedicated connection for locks
  }

  async acquire(
    resourceKey: string,
    options: RedisMutexOptions = {}
  ): Promise<() => Promise<void>> {
    const {
      retryDelayMs = 250,
      lockTimeoutMs = 5000,
      acquireTimeoutMs = 5000,
      maxRetries = Math.floor(acquireTimeoutMs / retryDelayMs),
    } = options;

    const lockKey = `${RedisMutex.LOCK_KEY_PREFIX}${resourceKey}`;
    const lockValue = this.generateLockId();
    const startTime = performance.now();
    let attempt = 0;

    while (
      performance.now() - startTime < acquireTimeoutMs &&
      attempt < maxRetries
    ) {
      attempt++;

      const acquired = await this.tryAcquire(lockKey, lockValue, lockTimeoutMs);
      if (acquired) {
        this.logger.debug(`Acquired lock ${lockKey} (attempt ${attempt})`);
        return this.createReleaseFn(lockKey, lockValue);
      }

      if (performance.now() - startTime + retryDelayMs >= acquireTimeoutMs) {
        break;
      }

      await this.delay(retryDelayMs);
    }

    throw new Error(
      `Failed to acquire lock for "${resourceKey}" after ${attempt} attempts (${Math.round(
        performance.now() - startTime
      )}ms)`
    );
  }

  private async tryAcquire(
    key: string,
    value: string,
    ttlMs: number
  ): Promise<boolean> {
    try {
      const result = await this.client.set(key, value, 'PX', ttlMs, 'NX');
      return result === 'OK';
    } catch (error) {
      this.logger.error(`Redis error during lock acquisition: ${error}`);
      return false;
    }
  }

  private createReleaseFn(
    lockKey: string,
    expectedValue: string
  ): () => Promise<void> {
    const releaseScript = `
      if redis.call("GET", KEYS[1]) == ARGV[1] then
        return redis.call("DEL", KEYS[1])
      else
        return 0
      end
    `;

    let released = false;

    return async (): Promise<void> => {
      if (released) {
        this.logger.warn(`Lock ${lockKey} already released`);
        return;
      }

      try {
        const result = await this.client.eval(
          releaseScript,
          1,
          lockKey,
          expectedValue
        );
        if (result === 1) {
          this.logger.debug(`Released lock ${lockKey}`);
        } else {
          this.logger.warn(`Lock ${lockKey} was already released or expired`);
        }
        released = true;
      } catch (error) {
        this.logger.error(`Failed to release lock ${lockKey}: ${error}`);
        throw error;
      }
    };
  }

  private generateLockId(): string {
    return `${process.pid}:${Date.now()}:${Math.random()
      .toString(36)
      .slice(2, 10)}`;
  }

  private delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}
