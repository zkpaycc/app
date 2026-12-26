import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { startApiProcess } from '@app/api';
import { createAppDataSource, waitForWorkerHeartbeats } from '@app/db';
import { parseWorkerConfig } from '@app/domain';
import { MonitorModule } from '@app/monitor';
import { startWorkerProcess } from '@app/process-host';
import { RelayModule } from '@app/relay';
import { SweeperModule } from '@app/sweeper';
import { SNAPSHOT_SHA256 } from '@zkpay/registry';
import { afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { findFreePort } from '../test/free-port.js';
import { startJsonRpcServer } from '../test/json-rpc-server.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const SIGNING_KEYS = {
  LOCAL_EVM_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  LOCAL_WEBHOOK_PRIVATE_KEYS: `0x${'22'.repeat(32)}`,
};

async function waitUntilReady(port: number): Promise<void> {
  await vi.waitFor(
    async () => {
      const ready = await fetch(`http://127.0.0.1:${String(port)}/readyz`);
      expect(ready.status).toBe(200);
    },
    { timeout: 15_000 },
  );
}

describe('api, monitor and worker together', () => {
  beforeAll(async () => {
    const ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });
    } finally {
      await ds.destroy();
    }
  });

  it('are alive and ready, and report which release they run', async () => {
    const imageDigest = 'sha256:test-digest';
    const node = await startJsonRpcServer();
    const baseEnv = {
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      ENABLED_NETWORKS: 'eip155:84532',
      RPC_CONFIG_JSON: JSON.stringify({
        networks: { 'eip155:84532': [{ name: 'node', url: node.url }] },
      }),
      IMAGE_DIGEST: imageDigest,
    };

    const api = await startApiProcess({
      ...baseEnv,
      PORT: '0',
      JWT_SECRET: 'x'.repeat(48),
      IP_HASH_PEPPER: 'f'.repeat(64),
    });
    const workerEnv = {
      ...baseEnv,
      PROBE_PORT: '0',
      ...SIGNING_KEYS,
    };
    const often = { heartbeatMs: 100 };
    const monitor = await startWorkerProcess(
      parseWorkerConfig(workerEnv),
      [new MonitorModule(workerEnv)],
      often,
    );
    const worker = await startWorkerProcess(
      parseWorkerConfig(workerEnv),
      [new SweeperModule(workerEnv), new RelayModule(workerEnv)],
      often,
    );

    try {
      for (const port of [api.port, monitor.probes.port, worker.probes.port]) {
        const live = await fetch(`http://127.0.0.1:${String(port)}/livez`);
        expect(live.status).toBe(200);
        await waitUntilReady(port);
      }

      const regRes = await fetch(`http://127.0.0.1:${String(api.port)}/v2/registry`);
      expect(regRes.status).toBe(200);
      expect(regRes.headers.get('x-zkpay-registry-sha256')).toBe(SNAPSHOT_SHA256);

      const heartbeats = await waitForWorkerHeartbeats(api.redis, {
        roles: ['monitor', 'sweeper', 'relay'],
        expectedImageTag: imageDigest,
        timeoutMs: 2_000,
        pollIntervalMs: 50,
      });
      expect(heartbeats.missingRoles).toEqual([]);
    } finally {
      await Promise.all([
        api.shutdown(),
        monitor.shutdown(),
        worker.shutdown(),
      ]);
      node.close();
    }
  });
});

describe('node dist/main.js', () => {
  const entryPoint = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const probePort = 19_102;
  const API_ENV = {
    NODE_ENV: 'production',
    JWT_SECRET: 'x'.repeat(48),
    IP_HASH_PEPPER: 'f'.repeat(64),
  };
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  function run(args: readonly string[], env: Readonly<Record<string, string>> = {}): ChildProcess {
    const child = spawn(process.execPath, [entryPoint, ...args], {
      env: {
        PATH: process.env['PATH'],
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        IMAGE_DIGEST: 'main-entry-point-test',
        PROBE_PORT: String(probePort),
        ...SIGNING_KEYS,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  }

  function linesOf({ stdout, stderr }: ChildProcess): string[] {
    const lines: string[] = [];
    for (const stream of [stdout, stderr]) {
      if (stream !== null) createInterface(stream).on('line', (line) => lines.push(line));
    }
    return lines;
  }

  const readLog = (lines: readonly string[]): unknown[] =>
    lines.map((line) => JSON.parse(line) as unknown);

  async function exitCodeOf(running: ChildProcess): Promise<number | null> {
    const [code] = (await once(running, 'exit')) as [number | null];
    return code;
  }

  it('runs sweeper and relay together and exits 0 within 10 s of SIGTERM', async () => {
    const worker = run(['sweeper', 'relay']);
    const readinessCheck = run([
      'check-readiness',
      '--roles=sweeper,relay',
      '--timeout-ms=15000',
      '--poll-ms=100',
    ]);
    expect(await exitCodeOf(readinessCheck)).toBe(0);
    await waitUntilReady(probePort);

    const signalledAt = Date.now();
    worker.kill('SIGTERM');
    expect(await exitCodeOf(worker)).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(10_000);
  });

  it('exits non-zero and says why when the roles must not share a process', async () => {
    const refused = run(['monitor', 'relay']);
    const lines = linesOf(refused);

    expect(await exitCodeOf(refused)).toBe(1);
    expect(lines.join()).toContain('cannot share a process');
  });

  it('writes nothing but lines of our log while the api starts, answers and stops', async () => {
    const port = await findFreePort();
    const api = run(['api'], { ...API_ENV, PORT: String(port) });
    const lines = linesOf(api);
    await waitUntilReady(port);

    api.kill('SIGTERM');

    expect(await exitCodeOf(api)).toBe(0);
    expect(readLog(lines)).toEqual(
      ['api_started', 'http_request', 'process_signal_received', 'api_stopping'].map((message) =>
        expect.objectContaining({ severity: 'INFO', message }) as unknown,
      ),
    );
  });

  it('says in the log why the api cannot start, and exits with 1', async () => {
    const taken = createServer().listen(0);
    onTestFinished(() => void taken.close());
    await once(taken, 'listening');
    const { port } = taken.address() as AddressInfo;
    const api = run(['api'], { ...API_ENV, PORT: String(port) });
    const lines = linesOf(api);

    expect(await exitCodeOf(api)).toBe(1);
    expect(readLog(lines).at(-1)).toMatchObject({
      severity: 'ERROR',
      message: 'fatal_boot_error',
      error: { code: 'EADDRINUSE' },
    });
  });
});
