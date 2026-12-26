import { CHAIN_FAMILIES, type ChainFamilyDriver } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { parseWorkerConfig } from '@app/domain';
import { startWorkerProcess, type RunningWorkerProcess } from '@app/process-host';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { INVENTED_NETWORK, INVENTED_RECORDS } from '../../../test/invented-family.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { providerAt, rpcConfigOf } from '../../../test/provider-at.js';
import { withNetworks, withOpenNetworks, writeRegistry } from '../../../test/registry.js';
import { DATABASE_URL, REDIS_URL } from '../../../test/stores.js';
import { ChainMonitor } from './chain-monitor.js';
import { MonitorModule } from './monitor-module.js';

const SEPOLIA = 'eip155:11155111';
const BASE_SEPOLIA = 'eip155:84532';
const registryOpenOn = (...networks: readonly string[]): Snapshot =>
  withOpenNetworks(getSnapshot(), networks);

describe('MonitorModule', () => {
  let resources: AsyncDisposableStack;
  let node: JsonRpcTestServer;
  let host: RunningWorkerProcess | undefined;

  beforeAll(async () => {
    const dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.destroy();
  });

  beforeEach(async () => {
    resources = new AsyncDisposableStack();
    node = await startJsonRpcServer();
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await host?.shutdown();
    host = undefined;
    node.close();
    await resources.disposeAsync();
  });

  async function start(
    registry: Snapshot,
    nodes: Readonly<Record<string, JsonRpcTestServer>>,
  ): Promise<void> {
    const providers = Object.entries(nodes).map(
      ([network, { url }]) => [network, [providerAt(url)]] as const,
    );
    const settings = {
      NODE_ENV: 'test',
      PROBE_PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      REGISTRY_OVERRIDE_PATH: await writeRegistry(resources, registry),
      RPC_CONFIG_JSON: rpcConfigOf(Object.fromEntries(providers)),
    };
    host = await startWorkerProcess(parseWorkerConfig(settings), [new MonitorModule(settings)]);
  }

  async function readiness(): Promise<number> {
    return (await fetch(`http://127.0.0.1:${String(host?.probes.port)}/readyz`)).status;
  }

  it('watches the networks that the registry has open, and no other', async () => {
    const planned = await startJsonRpcServer();
    resources.defer(() => {
      planned.close();
    });

    await start(registryOpenOn(SEPOLIA), { [SEPOLIA]: node, [BASE_SEPOLIA]: planned });

    await eventually(() => {
      expect(node.requests).not.toEqual([]);
    });
    expect(planned.requests).toEqual([]);
  });

  it('does not start while an open network has no node', async () => {
    const started = start(registryOpenOn(SEPOLIA, BASE_SEPOLIA), { [SEPOLIA]: node });

    await expect(started).rejects.toThrow(`Config error: no provider for ${BASE_SEPOLIA}`);
  });

  it('does not start with a network that it cannot watch', async () => {
    const driver = CHAIN_FAMILIES.get('eip155') as ChainFamilyDriver;
    resources.defer(CHAIN_FAMILIES.add({ ...driver, family: 'invented' }));

    const started = start(withNetworks(registryOpenOn(), [INVENTED_RECORDS]), {
      [INVENTED_NETWORK]: node,
    });

    await expect(started).rejects.toThrow(`No monitor can watch ${INVENTED_NETWORK}`);
  });

  it('is ready until its network stands still', async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    await start(registryOpenOn(SEPOLIA), { [SEPOLIA]: node });

    expect(await readiness()).toBe(200);
    vi.advanceTimersByTime(5 * 60_000 + 1);
    expect(await readiness()).toBe(503);
  });

  it('is not ready while one of its networks stands still', async () => {
    await start(registryOpenOn(SEPOLIA, BASE_SEPOLIA), { [SEPOLIA]: node, [BASE_SEPOLIA]: node });
    const progress = vi.spyOn(ChainMonitor.prototype, 'isMakingProgress');
    progress.mockImplementation(function (this: ChainMonitor) {
      return this === progress.mock.contexts[0];
    });

    expect(await readiness()).toBe(503);
  });
});
