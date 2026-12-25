import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { startApiProcess } from '@app/api';
import { RegistryProvider } from '@app/chain';
import {
  buildRedisClientOptions,
  createAppDataSource,
  parseBullMqConnection,
  readRedisProcessHeartbeats,
  waitForWorkerHeartbeats,
} from '@app/db';
import { parseRelayConfig, parseWorkerConfig } from '@app/domain';
import { MonitorModule } from '@app/monitor';
import { startWorkerProcess } from '@app/process-host';
import { createRelaySigningService, RelayModule } from '@app/relay';
import { SigningService } from '@app/signing';
import { SweeperModule } from '@app/sweeper';
import { SNAPSHOT_SHA256 } from '@zkpay/registry';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('process probes & Redis heartbeats (API-01)', () => {
  beforeAll(async () => {
    const ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });
    } finally {
      await ds.destroy();
    }
  });

  it('starts api, monitor and worker with /livez, /readyz, /v2/registry, and Redis worker heartbeats', async () => {
    const imageDigest = 'sha256:test-digest-api01';
    const baseEnv = {
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      ENABLED_NETWORKS: 'eip155:84532',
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
      LOCAL_EVM_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
    };
    const monitor = await startWorkerProcess(parseWorkerConfig(workerEnv), [
      new MonitorModule(workerEnv, { adapterOverrides: {} }),
    ]);
    const worker = await startWorkerProcess(parseWorkerConfig(workerEnv), [
      new SweeperModule(workerEnv),
      new RelayModule(workerEnv),
    ]);

    try {
      for (const port of [api.port, monitor.probes.port, worker.probes.port]) {
        const live = await fetch(`http://127.0.0.1:${String(port)}/livez`);
        expect(live.status).toBe(200);
        const ready = await fetch(`http://127.0.0.1:${String(port)}/readyz`);
        expect(ready.status).toBe(200);
      }

      const regRes = await fetch(`http://127.0.0.1:${String(api.port)}/v2/registry`);
      expect(regRes.status).toBe(200);
      expect(regRes.headers.get('x-zkpay-registry-sha256')).toBe(SNAPSHOT_SHA256);

      // Verify all 3 worker roles wrote ready=true heartbeats to Redis with imageDigest
      const heartbeats = await readRedisProcessHeartbeats(api.redis);
      const roles = new Set(
        heartbeats
          .filter((h) => h.imageDigest === imageDigest && h.ready)
          .map((h) => h.role),
      );
      expect(roles).toEqual(new Set(['monitor', 'sweeper', 'relay']));

      // OPS-06 check-readiness succeeds for matching tag and times out for non-matching tag
      const readyCheck = await waitForWorkerHeartbeats(api.redis, {
        roles: ['monitor', 'sweeper', 'relay'],
        expectedImageTag: imageDigest,
        timeoutMs: 2_000,
        pollIntervalMs: 50,
      });
      expect(readyCheck.ok).toBe(true);
      expect(readyCheck.missingRoles).toEqual([]);

      const wrongTagCheck = await waitForWorkerHeartbeats(api.redis, {
        roles: ['monitor', 'sweeper', 'relay'],
        expectedImageTag: 'v2.0.999-nonexistent',
        timeoutMs: 120,
        pollIntervalMs: 40,
      });
      expect(wrongTagCheck.ok).toBe(false);
      expect(wrongTagCheck.missingRoles).toEqual(['monitor', 'sweeper', 'relay']);
    } finally {
      await Promise.all([
        api.shutdown(),
        monitor.shutdown(),
        worker.shutdown(),
      ]);
    }
  });

  it('OPS-04 & WH-03: builds TLS CA options for Memorystore TOKEN_AUTH URLs and signs multi-key webhooks during rotation', async () => {
    const fakePem = '-----BEGIN CERTIFICATE-----\nMIIBFAKE\n-----END CERTIFICATE-----';
    const fakePemB64 = Buffer.from(fakePem, 'utf8').toString('base64');
    const url = 'rediss://default:valkey-secret-token@10.10.0.5:6379';

    const ioredisOpts = buildRedisClientOptions(url, { caCertPem: fakePemB64 });
    expect(ioredisOpts.username).toBe('default');
    expect(ioredisOpts.password).toBe('valkey-secret-token');
    expect(ioredisOpts.tls).toEqual({ ca: fakePem, rejectUnauthorized: true });

    const bullOpts = parseBullMqConnection(url, { caCertPem: fakePem }) as {
      username?: string;
      password?: string;
      tls?: { ca?: string; rejectUnauthorized?: boolean };
      maxRetriesPerRequest?: number | null;
    };
    expect(bullOpts.username).toBe('default');
    expect(bullOpts.password).toBe('valkey-secret-token');
    expect(bullOpts.tls).toEqual({ ca: fakePem, rejectUnauthorized: true });
    expect(bullOpts.maxRetriesPerRequest).toBeNull();

    // WH-03 multi-key rotation via createRelaySigningService
    const key1 = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
    const key2 = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
    const relayCfg = parseRelayConfig({
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      SIGNER_BACKEND: 'local-dev',
      LOCAL_WEBHOOK_PRIVATE_KEYS: `${key1},${key2}`,
    });
    const reg = new RegistryProvider({ nodeEnv: 'test' });
    const svc = createRelaySigningService(relayCfg, reg);
    expect(svc).toBeDefined();
    const nowSec = BigInt(Math.floor(Date.now() / 1000));
    const sigs = await svc?.signWebhook({
      id: 'evt_01KDSYWEJRNZNVM0JSY01JJQXD',
      timestamp: nowSec,
      bodyHash: '0xf2da176c42c24cd1d26c3265b7da22a331136aa18c577c777d426c681b27a650',
    });
    expect(sigs).toHaveLength(2);
    expect(sigs?.[0]?.signer).toBe('0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266');
    expect(sigs?.[1]?.signer).toBe('0x70997970C51812dc3A010C7d01b50e0d17dc79C8');
    const header = SigningService.formatWebhookSignatureHeader(sigs ?? []);
    expect(header.split(' ')).toHaveLength(2);
  });
});

describe('node dist/main.js', () => {
  const entryPoint = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const probePort = 19_102;
  const children: ChildProcess[] = [];

  afterEach(() => {
    for (const child of children.splice(0)) child.kill('SIGKILL');
  });

  function run(...args: string[]): ChildProcess {
    const child = spawn(process.execPath, [entryPoint, ...args], {
      env: {
        PATH: process.env['PATH'],
        NODE_ENV: 'test',
        DATABASE_URL,
        REDIS_URL,
        IMAGE_DIGEST: 'main-entry-point-test',
        PROBE_PORT: String(probePort),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  }

  async function exitCodeOf(running: ChildProcess): Promise<number | null> {
    const [code] = (await once(running, 'exit')) as [number | null];
    return code;
  }

  it('runs sweeper and relay together and exits 0 within 10 s of SIGTERM', async () => {
    const worker = run('sweeper', 'relay');
    await vi.waitFor(
      async () => {
        const ready = await fetch(`http://127.0.0.1:${String(probePort)}/readyz`);
        expect(ready.status).toBe(200);
      },
      { timeout: 10_000, interval: 100 },
    );
    const readinessCheck = run('check-readiness', '--roles=sweeper,relay', '--timeout-ms=2000');
    expect(await exitCodeOf(readinessCheck)).toBe(0);

    const signalledAt = Date.now();
    worker.kill('SIGTERM');
    expect(await exitCodeOf(worker)).toBe(0);
    expect(Date.now() - signalledAt).toBeLessThan(10_000);
  });

  it('exits non-zero and says why when the roles must not share a process', async () => {
    const refused = run('monitor', 'relay');
    let output = '';
    for (const stream of [refused.stdout, refused.stderr]) {
      stream?.on('data', (chunk: Buffer) => {
        output += chunk.toString();
      });
    }
    expect(await exitCodeOf(refused)).toBe(1);
    expect(output).toContain('cannot share a process');
  });
});
