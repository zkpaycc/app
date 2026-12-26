import { WORKER_ROLES, type WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { waitForWorkerHeartbeats, writeRedisProcessHeartbeat } from './heartbeats.js';
import { createRedisClient } from './index.js';

const VERSION = 'v2.1.0';

describe('worker heartbeats', () => {
  let redis: Redis;

  beforeAll(() => {
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
  });

  afterAll(async () => {
    await redis.quit();
  });

  const report = (role: WorkerRole, change: { imageTag?: string; ready?: boolean } = {}) =>
    writeRedisProcessHeartbeat(redis, {
      role,
      instanceId: `${role}-1`,
      imageTag: VERSION,
      ready: true,
      ...change,
    });

  const waitForAll = (timeoutMs = 0, reader = redis) =>
    waitForWorkerHeartbeats(reader, {
      roles: WORKER_ROLES,
      expectedImageTag: VERSION,
      timeoutMs,
      pollIntervalMs: 10,
    });

  it('say that every role runs the new version', async () => {
    await Promise.all(WORKER_ROLES.map((role) => report(role)));

    expect(await waitForAll()).toEqual({ ok: true, readyRoles: WORKER_ROLES, missingRoles: [] });
  });

  it.each<[string, () => Promise<unknown>]>([
    ['is missing', () => Promise.resolve()],
    ['runs another version', () => report('relay', { imageTag: 'v2.0.0' })],
    ['is not ready', () => report('relay', { ready: false })],
  ])('name a role that %s', async (_name, reportRelay) => {
    await Promise.all([report('monitor'), report('sweeper'), reportRelay()]);

    expect(await waitForAll()).toEqual({
      ok: false,
      readyRoles: ['monitor', 'sweeper'],
      missingRoles: ['relay'],
    });
  });

  it('count one ready worker, also next to another that is still starting', async () => {
    await Promise.all(WORKER_ROLES.map((role) => report(role)));
    await report('relay', { ready: false });

    expect((await waitForAll()).ok).toBe(true);
  });

  it('are waited for', async () => {
    await Promise.all([report('monitor'), report('sweeper')]);
    const waiting = waitForAll(5_000);
    await report('relay');

    expect((await waiting).ok).toBe(true);
  });

  it('end soon after a worker stops', async () => {
    await report('relay');

    const [key = ''] = await redis.keys('*');
    const lifetime = await redis.pttl(key);
    expect(lifetime).toBeGreaterThan(10_000);
    expect(lifetime).toBeLessThanOrEqual(20_000);
  });

  describe('on a network that loses answers', () => {
    let network: UnreliableNetwork;
    let reader: Redis;

    beforeEach(async () => {
      const proxied = await UnreliableNetwork.before(REDIS_URL);
      network = proxied.network;
      reader = createRedisClient(proxied.url).on('error', () => {});
      await reader.ping();
      await Promise.all(WORKER_ROLES.map((role) => report(role)));
    });

    afterEach(async () => {
      reader.disconnect();
      await network.close();
    });

    it('are asked for again', async () => {
      network.forgetConnections();

      expect(await waitForAll(5_000, reader)).toMatchObject({ ok: true });
    });

    it('come with the reason when the last question had no answer', async () => {
      network.goDown();

      expect(await waitForAll(0, reader)).toEqual({
        ok: false,
        readyRoles: [],
        missingRoles: WORKER_ROLES,
        error: expect.any(Error) as Error,
      });
    });
  });
});
