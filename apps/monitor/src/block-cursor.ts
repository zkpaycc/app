import type { Redis } from 'ioredis';

/** The last height of a network that was put on its queue. */
export class BlockCursor {
  private readonly key: string;
  /** Used when Valkey came back empty. */
  private lastSaved: bigint | undefined;

  constructor(
    network: string,
    private readonly redis: Redis,
  ) {
    this.key = `zkpay:monitor:cursor:${network}`;
  }

  async read(): Promise<bigint | undefined> {
    const height = await this.redis.get(this.key);
    return height === null ? this.lastSaved : BigInt(height);
  }

  async save(height: bigint): Promise<void> {
    await this.redis.set(this.key, height.toString(10));
    this.lastSaved = height;
  }
}
