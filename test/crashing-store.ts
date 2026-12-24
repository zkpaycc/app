import type { Redis } from 'ioredis';
import type { DataSource, EntityManager } from 'typeorm';

/**
 * Postgres and Valkey as a process sees them that can die at any call: before it, inside a
 * transaction, or right after the work is committed. A dead process gets nothing done any more. A
 * lost connection looks the same, but only to one call.
 */
export class CrashingStore {
  readonly dataSource: DataSource;
  readonly redis: Redis;
  private callsLeft = Infinity;
  private callsUntilDisconnect = Infinity;

  constructor(dataSource: DataSource, redis: Redis) {
    this.dataSource = this.wrap(dataSource, {
      transaction: (run: (manager: EntityManager) => Promise<unknown>) =>
        dataSource.transaction((manager) => run(this.wrap(manager))),
    });
    this.redis = this.wrap(redis);
  }

  get isDead(): boolean {
    return this.callsLeft <= 0;
  }

  get hasLostConnection(): boolean {
    return this.callsUntilDisconnect <= 0;
  }

  dieAfter(calls: number): void {
    this.callsLeft = calls;
  }

  disconnectAfter(calls: number): void {
    this.callsUntilDisconnect = calls;
  }

  private count(): void {
    this.callsLeft -= 1;
    if (this.isDead) throw new Error('The process died');
    this.callsUntilDisconnect -= 1;
    if (this.callsUntilDisconnect === 0) throw new Error('The connection was lost');
  }

  private wrap<T extends object>(target: T, overrides: object = {}): T {
    return new Proxy(target, {
      get: (_, name) => {
        const own = Reflect.get(overrides, name) as unknown;
        const member = own ?? (Reflect.get(target, name));
        if (typeof member !== 'function') return member;
        return (...args: unknown[]): unknown => {
          this.count();
          const result = Reflect.apply(member, target, args) as unknown;
          if (!(result instanceof Promise)) return result;
          return result.then((value: unknown) => {
            this.count();
            return value;
          });
        };
      },
    });
  }
}
