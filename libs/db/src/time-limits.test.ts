import { createServer, Socket, type AddressInfo } from 'node:net';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { createAppDataSource } from './data-source.js';
import { DATABASE_LIMITS } from './database-limits.js';
import { createRedisClient } from './redis-clients.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('a Postgres connection', () => {
  let network: UnreliableNetwork;
  let url: string;
  let dataSource: DataSource | undefined;

  beforeEach(async () => {
    ({ network, url } = await UnreliableNetwork.before(DATABASE_URL));
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (dataSource?.isInitialized === true) await dataSource.destroy();
    await network.close();
  });

  async function open(limits: Parameters<typeof createAppDataSource>[1]): Promise<DataSource> {
    dataSource = createAppDataSource(url, limits);
    return dataSource.initialize();
  }

  async function currentBackend(source: DataSource): Promise<number | undefined> {
    const rows: Array<{ pid: number }> = await source.query('SELECT pg_backend_pid() AS pid');
    return rows[0]?.pid;
  }

  it('gives up a query that gets no answer, and does not use the connection again', async () => {
    const source = await open({ connections: 1, longestQueryMs: 200 });
    network.forgetConnections();

    await expect(source.query('SELECT 1')).rejects.toThrow('Query read timeout');

    expect(await source.query('SELECT 1 AS answer')).toEqual([{ answer: 1 }]);
  });

  it('stops a statement that takes too long, and keeps the connection', async () => {
    const source = await open({ connections: 1, longestQueryMs: 200 });
    const before = await currentBackend(source);

    await expect(source.query('SELECT pg_sleep(20)')).rejects.toThrow('statement timeout');

    expect(await currentBackend(source)).toBe(before);
  });

  it('keeps the connection after an error, also before Postgres says that it is ready', async () => {
    const source = await open({ connections: 1 });
    const before = await currentBackend(source);
    network.delayLastByteOfReplies(20);

    await expect(source.query('SELECT 1 / 0')).rejects.toThrow('division by zero');

    expect(await currentBackend(source)).toBe(before);
  });

  it('gives a migration the time it needs', async () => {
    const source = await open(DATABASE_LIMITS.migrate);

    expect(await source.query('SHOW statement_timeout')).toEqual([{ statement_timeout: '0' }]);
  });

  it('frees the locks of a transaction whose process is gone', async () => {
    const source = await open(DATABASE_LIMITS.worker);

    expect(await source.query('SHOW idle_in_transaction_session_timeout')).toEqual([
      { idle_in_transaction_session_timeout: '1min' },
    ]);
  });

  it('gives up on a server that accepts the connection and stays silent', async () => {
    const silent = createServer(() => {}).listen(0, '127.0.0.1');
    await new Promise((resolve) => silent.once('listening', resolve));
    url = `postgresql://zkpay@127.0.0.1:${String((silent.address() as AddressInfo).port)}/zkpay`;
    try {
      await expect(open({ connections: 1, longestConnectMs: 200 })).rejects.toThrow(
        'connection timeout',
      );
    } finally {
      silent.close();
    }
  });

  it('is probed while a long migration keeps it quiet', async () => {
    const setKeepAlive = vi.spyOn(Socket.prototype, 'setKeepAlive');

    await open(DATABASE_LIMITS.migrate);

    expect(setKeepAlive).toHaveBeenCalledWith(true, 10_000);
  });
});

describe('a Redis connection', () => {
  const COUNTER = 'time-limits-count';
  let network: UnreliableNetwork;
  let redis: Redis;

  beforeEach(async () => {
    const proxied = await UnreliableNetwork.before(REDIS_URL);
    network = proxied.network;
    redis = createRedisClient(proxied.url);
    redis.on('error', () => {});
    await redis.del(COUNTER);
  });

  afterEach(async () => {
    redis.disconnect();
    await network.close();
  });

  it('gives up a command that gets no answer, and does not use the connection again', async () => {
    network.forgetConnections();

    await expect(redis.incr(COUNTER)).rejects.toThrow('Command timed out');

    const startedAt = performance.now();
    expect(await redis.ping()).toBe('PONG');
    expect(performance.now() - startedAt).toBeLessThan(900);
  });

  it('lets a copy wait longer, for the commands that wait on purpose', async () => {
    const copy = redis.duplicate({ maxRetriesPerRequest: null });
    try {
      expect(await copy.blpop('time-limits-empty-list', 2)).toBeNull();
    } finally {
      copy.disconnect();
    }
  });
});
