import type { Redis } from 'ioredis';
import { TimeLimitedRedis, type RedisClientOptions } from './time-limited-redis.js';

const RETIRE_AFTER_IDLE_MS = 10_000;

type SendCommand = Redis['sendCommand'];

/**
 * An `ioredis` client for a process that gets no CPU between requests, as on Cloud Run with
 * request-based billing. A connection the network dropped in that time looks open, and a command
 * sent on it is lost. An idle connection is therefore replaced before its next command, which
 * `ioredis` queues until the new one is ready.
 */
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
