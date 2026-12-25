import { createRedisClient, writeRedisProcessHeartbeat } from '@app/db';
import type { WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { REDIS_URL } from '../test/stores.js';
import { checkWorkerReadiness } from './check-readiness.js';

const RELEASE = 'v2.1.0-check';

describe('checkWorkerReadiness', () => {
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
      imageTag: RELEASE,
      ready: true,
      ...change,
    });

  const check = (...flags: string[]) =>
    checkWorkerReadiness(flags, { REDIS_URL, IMAGE_TAG: RELEASE });

  it('passes when every role runs the release and is ready', async () => {
    await Promise.all([report('monitor'), report('sweeper'), report('relay')]);

    expect(await check('--timeout-ms=1')).toBe(true);
  });

  it('waits for a role that is still starting', async () => {
    await report('monitor', { ready: false });
    const checking = check('--roles=monitor', '--timeout-ms=5000', '--poll-ms=20');
    await report('monitor');

    expect(await checking).toBe(true);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['is missing', () => report('monitor')],
    [
      'runs another release',
      () => Promise.all([report('monitor'), report('relay', { imageTag: 'v2.0.0' })]),
    ],
    [
      'is not ready',
      () => Promise.all([report('monitor'), report('relay', { ready: false })]),
    ],
  ])('fails when a role %s', async (_case, reportRoles) => {
    await reportRoles();

    expect(await check('--roles=monitor,relay', '--timeout-ms=1')).toBe(false);
  });

  it('names the setting that is missing', async () => {
    await expect(checkWorkerReadiness([], { IMAGE_TAG: RELEASE })).rejects.toThrow(/REDIS_URL/);
  });

  it.each([
    ['a role that does not exist', '--roles=monitor,worker'],
    ['no role at all', '--roles='],
    ['a time with a unit', '--timeout-ms=5m'],
    ['a time of 0', '--poll-ms=0'],
    ['a flag that does not exist', '--role=monitor'],
    ['a flag without a value', '--roles'],
  ])('refuses %s instead of checking something else', async (_case, flag) => {
    await expect(check(flag)).rejects.toThrow();
  });
});
