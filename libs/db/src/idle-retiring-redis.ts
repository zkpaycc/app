import type { Redis } from 'ioredis';
import { TimeLimitedRedis, type RedisClientOptions } from './time-limited-redis.js';

const RETIRE_AFTER_IDLE_MS = 10_000;

type SendCommand = Redis['sendCommand'];

/** Cloud Run withholds CPU between requests. A command on a connection dropped then is lost. */
export class IdleRetiringRedis extends TimeLimitedRedis {
  private lastSentAt = Date.now();

  constructor(options: RedisClientOptions) {
    super({ ...options, retryStrategy: (attempt) => Math.min((attempt - 1) * 50, 2_000) });
  }

  override sendCommand(...args: Parameters<SendCommand>): ReturnType<SendCommand> {
    if (this.isIdle()) this.stream.destroy();
    this.lastSentAt = Date.now();
    return super.sendCommand(...args);
  }

  /** A subscriber is never idle: it would miss messages while it reconnects. */
  private isIdle(): boolean {
    return (
      this.status === 'ready' &&
      !this.condition?.subscriber &&
      this.commandQueue.length === 0 &&
      Date.now() - this.lastSentAt >= RETIRE_AFTER_IDLE_MS
    );
  }
}
