import { startApiProcess } from '@app/api';
import { ProcessHeartbeatEntity, createAppDataSource } from '@app/db';
import { startMonitorProcess } from '@app/monitor';
import { startRelayProcess } from '@app/relay';
import { startSweeperProcess } from '@app/sweeper';
import { SNAPSHOT_SHA256 } from '@zkpay/registry';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';

describe('4-process runtime probes & heartbeats (API-01)', () => {
  beforeAll(async () => {
    const ds = createAppDataSource(DATABASE_URL);
    await ds.initialize();
    try {
      await ds.runMigrations({ transaction: 'each' });
    } finally {
      await ds.destroy();
    }
  });

  afterAll(async () => {
    // Cleanup handled per test
  });

  it('starts api, monitor, sweeper, relay with /livez, /readyz, /v2/registry, and worker heartbeats', async () => {
    const imageDigest = 'sha256:test-digest-api01';
    const baseEnv = {
      NODE_ENV: 'test',
      DATABASE_URL,
      REDIS_URL,
      ENABLED_NETWORKS: 'eip155:8453',
      IMAGE_DIGEST: imageDigest,
    };

    const api = await startApiProcess({
      ...baseEnv,
      PORT: '0',
      JWT_SECRET: 'x'.repeat(48),
      IP_HASH_PEPPER: 'f'.repeat(64),
    });
    const monitor = await startMonitorProcess(
      { ...baseEnv, PROBE_PORT: '0' },
      { adapterOverrides: {} },
    );
    const sweeper = await startSweeperProcess({ ...baseEnv, PROBE_PORT: '0' });
    const relay = await startRelayProcess({ ...baseEnv, PROBE_PORT: '0' });

    try {
      // Check /livez and /readyz on all 4 roles
      for (const port of [api.port, monitor.probes.port, sweeper.probes.port, relay.probes.port]) {
        const live = await fetch(`http://127.0.0.1:${String(port)}/livez`);
        expect(live.status).toBe(200);
        const ready = await fetch(`http://127.0.0.1:${String(port)}/readyz`);
        expect(ready.status).toBe(200);
      }

      // Check GET /v2/registry raw bytes + sha256 header
      const regRes = await fetch(`http://127.0.0.1:${String(api.port)}/v2/registry`);
      expect(regRes.status).toBe(200);
      expect(regRes.headers.get('x-zkpay-registry-sha256')).toBe(SNAPSHOT_SHA256);

      // Verify all 3 worker roles wrote ready=true rows to process_heartbeats with imageDigest
      const heartbeats = await api.dataSource.getRepository(ProcessHeartbeatEntity).find();
      const roles = new Set(
        heartbeats
          .filter((h) => h.imageDigest === imageDigest && h.ready)
          .map((h) => h.role),
      );
      expect(roles).toEqual(new Set(['monitor', 'sweeper', 'relay']));
    } finally {
      await Promise.all([
        api.shutdown(),
        monitor.shutdown(),
        sweeper.shutdown(),
        relay.shutdown(),
      ]);
    }
  });
});
