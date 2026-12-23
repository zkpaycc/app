import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAppDataSource } from './data-source.js';
import { createIdleRetiringRedisClient, createRedisClient } from './queues.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

/** Blocks timers and socket events, which is what losing the CPU between requests looks like. */
function freezeEventLoop(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Forwards TCP, and can delay replies or swallow packets without closing anything. */
class UnreliableNetwork {
  private replyDelayMs = 0;
  private readonly links = new Set<{ readonly sockets: readonly Socket[]; forgotten: boolean }>();
  private readonly server: Server;

  constructor(port: number, host: string) {
    this.server = createServer((client) => {
      const upstream = connect(port, host);
      const link = { sockets: [client, upstream], forgotten: false };
      this.links.add(link);
      this.forward(client, upstream, link, () => 0);
      this.forward(upstream, client, link, () => this.replyDelayMs);
    });
  }

  private forward(
    from: Socket,
    to: Socket,
    link: { readonly forgotten: boolean },
    delayMs: () => number,
  ): void {
    from.on('data', (chunk) => {
      if (link.forgotten) return;
      if (delayMs() === 0) to.write(chunk);
      else setTimeout(() => to.write(chunk), delayMs());
    });
    from.on('error', () => {});
    from.on('close', () => to.destroy());
  }

  async listen(): Promise<number> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return (this.server.address() as AddressInfo).port;
  }

  forgetConnections(): void {
    for (const link of this.links) link.forgotten = true;
  }

  delayReplies(ms: number): void {
    this.replyDelayMs = ms;
  }

  async close(): Promise<void> {
    for (const link of this.links) for (const socket of link.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }
}

async function openThroughUnreliableNetwork(
  url: string,
): Promise<{ readonly network: UnreliableNetwork; readonly url: string }> {
  const target = new URL(url);
  const network = new UnreliableNetwork(Number(target.port), target.hostname);
  target.port = String(await network.listen());
  return { network, url: target.toString() };
}

describe('Postgres connections dropped while the process has no CPU', () => {
  let network: UnreliableNetwork;
  let dataSource: DataSource;

  beforeEach(async () => {
    const proxied = await openThroughUnreliableNetwork(DATABASE_URL);
    network = proxied.network;
    dataSource = createAppDataSource(proxied.url);
    await dataSource.initialize();
  });

  afterEach(async () => {
    await dataSource.destroy();
    await network.close();
  });

  async function currentBackend(): Promise<number> {
    const rows: Array<{ pid: number }> = await dataSource.query('SELECT pg_backend_pid() AS pid');
    return rows[0]?.pid ?? 0;
  }

  it('answers the first query after Postgres closed the idle connection', async () => {
    const direct = createAppDataSource(DATABASE_URL);
    const admin = createAppDataSource(DATABASE_URL);
    await Promise.all([direct.initialize(), admin.initialize()]);
    const rows: Array<{ pid: number }> = await direct.query('SELECT pg_backend_pid() AS pid');
    const terminated = admin.query('SELECT pg_terminate_backend($1) FROM pg_sleep(0.2)', [
      rows[0]?.pid,
    ]);
    await new Promise((resolve) => setTimeout(resolve, 50));

    freezeEventLoop(1_200);
    try {
      expect(await direct.query('SELECT 1 AS alive')).toEqual([{ alive: 1 }]);
    } finally {
      await terminated;
      await Promise.all([direct.destroy(), admin.destroy()]);
    }
  });

  it('replaces a connection the network forgot instead of hanging on it', async () => {
    const before = await currentBackend();
    network.forgetConnections();
    freezeEventLoop(1_200);

    const startedAt = Date.now();
    const after = await currentBackend();

    expect(after).not.toBe(before);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('replaces a connection past the idle timeout without waiting for it to answer', async () => {
    const before = await currentBackend();
    network.forgetConnections();
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, 'now').mockReturnValue(later);

    const startedAt = performance.now();
    const after = await currentBackend().finally(() => {
      clock.mockRestore();
    });

    expect(after).not.toBe(before);
    expect(performance.now() - startedAt).toBeLessThan(900);
  });

  it('keeps using a healthy idle connection', async () => {
    const before = await currentBackend();
    freezeEventLoop(1_200);
    expect(await currentBackend()).toBe(before);
  });
});

describe('Redis connections dropped while the process has no CPU', () => {
  const COUNTER = 'idle-connection-count';
  let network: UnreliableNetwork;
  let redis: Redis;

  beforeEach(async () => {
    const proxied = await openThroughUnreliableNetwork(REDIS_URL);
    network = proxied.network;
    redis = createIdleRetiringRedisClient(proxied.url);
    redis.on('error', () => {});
    await redis.del(COUNTER);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    redis.disconnect();
    await network.close();
  });

  function passIdleTime(): void {
    const later = Date.now() + 10_000;
    vi.spyOn(Date, 'now').mockReturnValue(later);
  }

  it('runs commands once and in order after the network forgot the idle connection', async () => {
    network.forgetConnections();
    passIdleTime();

    const startedAt = performance.now();
    const [first, piped, transaction, last] = await Promise.all([
      redis.incr(COUNTER),
      redis.pipeline().incr(COUNTER).incr(COUNTER).exec(),
      redis.multi().incr(COUNTER).incr(COUNTER).exec(),
      redis.incr(COUNTER),
    ]);

    expect([first, piped, transaction, last]).toEqual([
      1,
      [[null, 2], [null, 3]],
      [[null, 4], [null, 5]],
      6,
    ]);
    expect(performance.now() - startedAt).toBeLessThan(1_000);
  });

  it('runs a command once after the server closed the connection during a freeze', async () => {
    const admin = createRedisClient(REDIS_URL);
    await admin.client('KILL', 'ID', await redis.client('ID'));
    freezeEventLoop(200);
    try {
      expect(await redis.incr(COUNTER)).toBe(1);
    } finally {
      await admin.quit();
    }
  });

  it('keeps a connection that was used recently', async () => {
    const before = await redis.client('ID');
    expect(await redis.client('ID')).toBe(before);
  });

  it('keeps a connection that still owes a reply', async () => {
    const before = await redis.client('ID');
    network.delayReplies(200);
    const slow = redis.incr(COUNTER);
    passIdleTime();
    expect(await redis.client('ID')).toBe(before);
    expect(await slow).toBe(1);
  });

  it('keeps an idle subscriber connected, so it misses no message', async () => {
    let reconnects = 0;
    redis.on('close', () => {
      reconnects += 1;
    });
    await redis.subscribe('idle-connection-first');
    passIdleTime();
    await redis.subscribe('idle-connection-second');
    expect(reconnects).toBe(0);
  });
});
