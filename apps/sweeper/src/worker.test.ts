import { RegistryProvider, RpcProviderPool } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { LocalDevKeyBackend, SigningService } from '@app/signing';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BroadcastTrackOutcome } from './executors/contract.js';
import { SweeperNetworkWorker } from './worker.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const NETWORK = 'eip155:8453';
const LEASE_KEY = `zkpay:lease:sweeper:${NETWORK}`;

describe('SweeperNetworkWorker', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let tracking: PromiseWithResolvers<BroadcastTrackOutcome>;
  let trackingStarted: PromiseWithResolvers<undefined>;
  const executeCandidates = vi.fn(() => Promise.resolve({ sweptCount: 0 }));

  beforeAll(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    redis = new Redis(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.del(LEASE_KEY);
    tracking = Promise.withResolvers();
    trackingStarted = Promise.withResolvers();
    executeCandidates.mockClear();
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  function createWorker(): SweeperNetworkWorker {
    const registry = new RegistryProvider({ nodeEnv: 'test' }).client;
    return new SweeperNetworkWorker({
      network: NETWORK,
      dataSource,
      redis,
      registry,
      holderId: 'stopping-sweeper',
      pool: new RpcProviderPool({
        network: NETWORK,
        providers: [{ name: 'unused', url: 'http://127.0.0.1:1', capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 } }],
      }),
      signingService: new SigningService({
        backend: new LocalDevKeyBackend({ nodeEnv: 'test' }),
        registry,
      }),
      executor: {
        family: 'eip155',
        network: NETWORK,
        trackBroadcastTransactions: () => {
          trackingStarted.resolve(undefined);
          return tracking.promise;
        },
        executeCandidates,
      },
    });
  }

  it('has started while its first pass is still running', async () => {
    const worker = createWorker();
    await worker.start();
    await trackingStarted.promise;

    tracking.resolve({ included: 0, bumped: 0 });
    await worker.stop();
    expect(executeCandidates).not.toHaveBeenCalled();
  });

  it('waits on stop for the first pass that start left running', async () => {
    const worker = createWorker();
    await worker.start();
    await trackingStarted.promise;

    const stopped = worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const holderDuringPass = await redis.get(LEASE_KEY);
    tracking.resolve({ included: 0, bumped: 0 });
    await stopped;

    expect(holderDuringPass).toContain('stopping-sweeper');
  });

  it('keeps the lease until the running pass has finished', async () => {
    const worker = createWorker();
    const pass = worker.runPassOnce();
    await trackingStarted.promise;

    const stopped = worker.stop();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const holderDuringPass = await redis.get(LEASE_KEY);
    tracking.resolve({ included: 0, bumped: 0 });
    await Promise.all([pass, stopped]);

    expect(holderDuringPass).toContain('stopping-sweeper');
    expect(await redis.get(LEASE_KEY)).toBeNull();
  });

  it('starts no new sweep once it has been asked to stop', async () => {
    const worker = createWorker();
    const pass = worker.runPassOnce();
    await trackingStarted.promise;

    const stopped = worker.stop();
    tracking.resolve({ included: 0, bumped: 0 });
    await Promise.all([pass, stopped]);

    expect(executeCandidates).not.toHaveBeenCalled();
  });
});
