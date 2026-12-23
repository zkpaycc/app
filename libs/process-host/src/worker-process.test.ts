import {
  createAppDataSource,
  createRedisClient,
  readRedisProcessHeartbeats,
} from '@app/db';
import { parseWorkerConfig, type WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ModuleContext, ProcessModule } from './process-module.js';
import { startWorkerProcess } from './worker-process.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const IMAGE_TAG = 'process-host-test';

const config = parseWorkerConfig({
  NODE_ENV: 'test',
  DATABASE_URL,
  REDIS_URL,
  IMAGE_DIGEST: IMAGE_TAG,
  PROBE_PORT: '0',
});

class FakeModule implements ProcessModule {
  context: ModuleContext | undefined;
  ready = true;
  stopCalls = 0;
  onStart: () => Promise<void> = () => Promise.resolve();
  onStop: () => Promise<void> = () => Promise.resolve();

  constructor(readonly role: WorkerRole) {}

  async start(context: ModuleContext): Promise<void> {
    this.context = context;
    await this.onStart();
  }

  isReady(): boolean {
    return this.ready;
  }

  async stop(): Promise<void> {
    this.stopCalls += 1;
    await this.onStop();
  }
}

async function expectConnectionsClosed(module: FakeModule): Promise<void> {
  expect(module.context?.dataSource.isInitialized).toBe(false);
  await vi.waitFor(() => {
    expect(module.context?.redis.status).toBe('end');
  });
}

describe('startWorkerProcess', () => {
  let observer: Redis;
  let sweeper: FakeModule;
  let relay: FakeModule;

  beforeAll(async () => {
    const dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations({ transaction: 'each' });
    await dataSource.destroy();
    observer = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    const stale = await observer.keys('zkpay:heartbeat:*');
    if (stale.length > 0) await observer.del(...stale);
    sweeper = new FakeModule('sweeper');
    relay = new FakeModule('relay');
  });

  afterAll(async () => {
    await observer.quit();
  });

  async function readReadyByRole(): Promise<Record<string, boolean>> {
    const heartbeats = await readRedisProcessHeartbeats(observer);
    return Object.fromEntries(
      heartbeats.filter((beat) => beat.imageDigest === IMAGE_TAG).map((beat) => [beat.role, beat.ready]),
    );
  }

  it('gives every module the same connections and registry', async () => {
    const running = await startWorkerProcess(config, [sweeper, relay]);
    await running.shutdown();

    expect(relay.context?.dataSource).toBe(sweeper.context?.dataSource);
    expect(relay.context?.redis).toBe(sweeper.context?.redis);
    expect(relay.context?.registry).toBe(sweeper.context?.registry);
  });

  it('answers /readyz with 200 and writes one heartbeat per role when everything is ready', async () => {
    const running = await startWorkerProcess(config, [sweeper, relay]);
    try {
      const response = await fetch(`http://127.0.0.1:${String(running.probes.port)}/readyz`);
      expect(response.status).toBe(200);
      expect(await readReadyByRole()).toEqual({ sweeper: true, relay: true });
    } finally {
      await running.shutdown();
    }
  });

  it('fails /readyz when one module is not ready, and marks only that role in Redis', async () => {
    relay.ready = false;
    const running = await startWorkerProcess(config, [sweeper, relay]);
    try {
      const response = await fetch(`http://127.0.0.1:${String(running.probes.port)}/readyz`);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        checks: { postgres: { ok: true }, redis: { ok: true }, sweeper: { ok: true }, relay: { ok: false } },
      });
      expect(await readReadyByRole()).toEqual({ sweeper: true, relay: false });
    } finally {
      await running.shutdown();
    }
  });

  it('stops modules at the same time', async () => {
    const relayStopping = Promise.withResolvers<undefined>();
    sweeper.onStop = async () => {
      await relayStopping.promise;
    };
    relay.onStop = () => {
      relayStopping.resolve(undefined);
      return Promise.resolve();
    };
    const running = await startWorkerProcess(config, [sweeper, relay], { moduleStopTimeoutMs: 1_000 });

    await expect(running.shutdown()).resolves.toBeUndefined();
  });

  it('stops each module once when shutdown is called twice', async () => {
    const running = await startWorkerProcess(config, [sweeper, relay]);
    await Promise.all([running.shutdown(), running.shutdown()]);
    expect([sweeper.stopCalls, relay.stopCalls]).toEqual([1, 1]);
  });

  it('still stops the other module and closes connections when one module fails to stop', async () => {
    sweeper.onStop = () => Promise.reject(new Error('sweeper stuck'));
    const running = await startWorkerProcess(config, [sweeper, relay]);

    await expect(running.shutdown()).rejects.toThrow(/did not stop cleanly/);
    expect(relay.stopCalls).toBe(1);
    await expectConnectionsClosed(relay);
  });

  it('gives up on a module that never stops and still closes connections', async () => {
    sweeper.onStop = () => new Promise(() => {});
    const running = await startWorkerProcess(config, [sweeper, relay], { moduleStopTimeoutMs: 100 });

    await expect(running.shutdown()).rejects.toThrow(/did not stop cleanly/);
    await expectConnectionsClosed(relay);
  });

  it('closes everything already started when a module fails to start', async () => {
    relay.onStart = () => Promise.reject(new Error('no webhook queue'));

    await expect(startWorkerProcess(config, [sweeper, relay])).rejects.toThrow(
      /Module relay failed to start: no webhook queue/,
    );
    expect([sweeper.stopCalls, relay.stopCalls]).toEqual([1, 1]);
    await expectConnectionsClosed(sweeper);
    expect(await readReadyByRole()).toEqual({});
  });

  it('stops the modules when the probe port is already taken', async () => {
    const first = await startWorkerProcess(config, [sweeper]);
    try {
      const clashing = { ...config, PROBE_PORT: first.probes.port };
      await expect(startWorkerProcess(clashing, [relay])).rejects.toThrow(/EADDRINUSE/);
      expect(relay.stopCalls).toBe(1);
      await expectConnectionsClosed(relay);
    } finally {
      await first.shutdown();
    }
  });
});
