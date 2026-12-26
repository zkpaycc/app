import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getChainFamily, registerChainFamily, type ChainFamilyDriver } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { parseWorkerConfig } from '@app/domain';
import { startWorkerProcess, type RunningWorkerProcess } from '@app/process-host';
import { getSnapshot } from '@zkpay/registry';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { ChainMonitor } from './chain-monitor.js';
import { MonitorModule } from './monitor-module.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const SEPOLIA = 'eip155:11155111';
const BASE_SEPOLIA = 'eip155:84532';

describe('MonitorModule', () => {
  let node: JsonRpcTestServer;
  let host: RunningWorkerProcess | undefined;

  beforeAll(async () => {
    const dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    node = await startJsonRpcServer();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await host?.shutdown();
    host = undefined;
    node.close();
  });

  async function start(networks: string[], env: Record<string, string> = {}): Promise<void> {
    const settings = {
      NODE_ENV: 'test',
      PROBE_PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      ENABLED_NETWORKS: networks.join(),
      RPC_CONFIG_JSON: JSON.stringify({
        networks: Object.fromEntries(
          networks.map((network) => [network, [{ name: 'node', url: node.url }]]),
        ),
      }),
      ...env,
    };
    host = await startWorkerProcess(parseWorkerConfig(settings), [new MonitorModule(settings)]);
  }

  async function readiness(): Promise<number> {
    return (await fetch(`http://127.0.0.1:${String(host?.probes.port)}/readyz`)).status;
  }

  it('does not start with a network that it cannot watch', async () => {
    const driver = getChainFamily('eip155') as ChainFamilyDriver;
    const unregister = registerChainFamily({ ...driver, family: 'other' });
    const snapshot = getSnapshot();
    const [network] = snapshot.networks;
    const networks = [...snapshot.networks, { ...network, caip2: 'other:1', family: 'other' }];
    const folder = mkdtempSync(join(tmpdir(), 'zkpay-registry-'));
    const path = join(folder, 'snapshot.json');
    writeFileSync(path, JSON.stringify({ ...snapshot, networks }));

    const started = start(['other:1'], { REGISTRY_OVERRIDE_PATH: path });

    await expect(started).rejects.toThrow('No monitor can watch other:1');
    rmSync(folder, { recursive: true });
    unregister();
  });

  it('is ready until its network stands still', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    await start([SEPOLIA]);

    expect(await readiness()).toBe(200);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(await readiness()).toBe(503);
  });

  it('is not ready while one of its networks stands still', async () => {
    await start([SEPOLIA, BASE_SEPOLIA]);
    const progress = vi.spyOn(ChainMonitor.prototype, 'isMakingProgress');
    progress.mockImplementation(function (this: ChainMonitor) {
      return this === progress.mock.contexts[0];
    });

    expect(await readiness()).toBe(503);
  });
});
