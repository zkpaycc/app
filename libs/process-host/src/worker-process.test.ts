import {
  createAppDataSource,
  createRedisClient,
  waitForWorkerHeartbeats,
} from '@app/db';
import { parseWorkerConfig, type WorkerRole } from '@app/domain';
import type { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { DATABASE_URL, REDIS_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import type { ModuleContext, ProcessModule } from './process-module.js';
import { startWorkerProcess, type RunningWorkerProcess } from './worker-process.js';

const IMAGE_TAG = 'process-host-test';

const config = parseWorkerConfig({
  NODE_ENV: 'test',
  DATABASE_URL,
  REDIS_URL,
  IMAGE_TAG,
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
  await eventually(() => {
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

  const readHeartbeats = () =>
    waitForWorkerHeartbeats(observer, {
      roles: ['sweeper', 'relay'],
      expectedImageTag: IMAGE_TAG,
      timeoutMs: 0,
      pollIntervalMs: 0,
    });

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
      await eventually(async () => {
        expect((await readHeartbeats()).readyRoles).toEqual(['sweeper', 'relay']);
      });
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
      await eventually(async () => {
        expect((await readHeartbeats()).readyRoles).toEqual(['sweeper']);
      });
    } finally {
      await running.shutdown();
    }
  });

  it('names the store that is down on /readyz, and nothing more', async () => {
    const running = await startWorkerProcess(config, [relay]);
    relay.context?.redis.disconnect();

    const response = await fetch(`http://127.0.0.1:${String(running.probes.port)}/readyz`);

    expect(await response.json()).toEqual({
      status: 'not_ready',
      role: 'relay',
      checks: { postgres: { ok: true }, redis: { ok: false }, relay: { ok: true } },
    });
    await running.shutdown().catch(() => {});
  });

  it('logs why it lost its connection to Valkey', async () => {
    const { network, url } = await UnreliableNetwork.before(REDIS_URL);
    const log = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      const running = await startWorkerProcess(
        { ...config, NODE_ENV: 'development', REDIS_URL: url },
        [relay],
      );
      network.goDown();
      await eventually(() => {
        const lines = log.mock.calls.map(([line]) => JSON.parse(String(line)) as object);
        expect(lines).toContainEqual(
          expect.objectContaining({
            service: 'relay',
            message: 'redis_connection_failed',
            error: expect.anything() as unknown,
          }),
        );
      });
      network.comeUp();
      await running.shutdown();
    } finally {
      log.mockRestore();
      await network.close();
    }
  });

  describe('/livez', () => {
    let running: RunningWorkerProcess;

    beforeEach(async () => {
      running = await startWorkerProcess(config, [relay], { heartbeatMs: 10, hangsAfterMs: 300 });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await running.shutdown();
    });

    async function statusAfter(ms: number): Promise<number> {
      await new Promise((resolve) => setTimeout(resolve, ms));
      return (await fetch(`http://127.0.0.1:${String(running.probes.port)}/livez`)).status;
    }

    it('answers 200 for as long as the checks of the process come back', async () => {
      expect(await statusAfter(500)).toBe(200);
    });

    it('answers 200 while Postgres fails, which a restart does not repair', async () => {
      vi.spyOn(running.dataSource, 'query').mockRejectedValue(new Error('no route to host'));
      expect(await statusAfter(500)).toBe(200);
    });

    it('answers 503 once they hang, so that the platform starts a new process', async () => {
      vi.spyOn(running.dataSource, 'query').mockReturnValue(new Promise(() => {}));
      expect(await statusAfter(500)).toBe(503);
    });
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
    expect((await readHeartbeats()).readyRoles).toEqual([]);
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
