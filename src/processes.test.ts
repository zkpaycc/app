import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { listNetworks } from '@zkpay/registry';
import { afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { eventually } from '../test/eventually.js';
import { findFreePort } from '../test/free-port.js';
import { startJsonRpcServer } from '../test/json-rpc-server.js';
import { providerAt, rpcConfigOf } from '../test/provider-at.js';
import { DATABASE_URL, REDIS_URL, openEmptyDatabase } from '../test/stores.js';
import { UnreliableNetwork } from '../test/unreliable-network.js';

const SIGNING_KEYS = {
  LOCAL_EVM_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  LOCAL_SOLANA_KEYPAIR_JSON: JSON.stringify(Array(32).fill(0x11)),
  LOCAL_SUI_PRIVATE_KEY: `0x${'11'.repeat(32)}`,
  LOCAL_WEBHOOK_PRIVATE_KEYS: `0x${'22'.repeat(32)}`,
};

/** Takes the node for one of every network that the registry has open. */
function rpcConfigWith(url: string): string {
  const open = listNetworks({ status: 'active' }).map(({ caip2 }) => caip2);
  return rpcConfigOf(Object.fromEntries(open.map((network) => [network, [providerAt(url)]])));
}

describe('node dist/main.js', () => {
  const entryPoint = fileURLToPath(new URL('../dist/main.js', import.meta.url));
  const API_ENV = {
    NODE_ENV: 'production',
    JWT_SECRET: 'x'.repeat(48),
    IP_HASH_PEPPER: 'f'.repeat(64),
  };
  const children: ChildProcess[] = [];

  beforeAll(async () => {
    await (await openEmptyDatabase()).destroy();
  });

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
        IMAGE_TAG: 'main-entry-point-test',
        RPC_CONFIG_JSON: rpcConfigWith('http://127.0.0.1:9'),
        ...SIGNING_KEYS,
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    children.push(child);
    return child;
  }

  async function waitUntilReady(port: string): Promise<void> {
    await eventually(
      async () => {
        const ready = await fetch(`http://127.0.0.1:${port}/readyz`);
        expect(ready.status).toBe(200);
      },
      { timeout: 15_000 },
    );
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

  it('runs the api, the monitor and the worker of one release side by side', async () => {
    const node = await startJsonRpcServer();
    onTestFinished(() => {
      node.close();
    });
    const nodes = { RPC_CONFIG_JSON: rpcConfigWith(node.url) };
    const ports = [await findFreePort(), await findFreePort(), await findFreePort()].map(String);
    const [apiPort = '', monitorPort = '', workerPort = ''] = ports;

    run(['api'], { ...API_ENV, ...nodes, PORT: apiPort });
    run(['monitor'], { ...nodes, PROBE_PORT: monitorPort });
    run(['sweeper', 'relay'], { ...nodes, PROBE_PORT: workerPort });

    await Promise.all(ports.map(waitUntilReady));
    const check = run(['check-readiness', '--timeout-ms=15000', '--poll-ms=100']);
    expect(await exitCodeOf(check)).toBe(0);
  });

  it('stops within 10 s of SIGTERM, with exit code 0', async () => {
    const port = String(await findFreePort());
    const worker = run(['sweeper', 'relay'], { PROBE_PORT: port });
    await waitUntilReady(port);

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
    const port = String(await findFreePort());
    const api = run(['api'], { ...API_ENV, PORT: port });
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

  describe('while it cannot reach Postgres yet', () => {
    let network: UnreliableNetwork;
    let url: string;

    beforeEach(async () => {
      ({ network, url } = await UnreliableNetwork.before(DATABASE_URL));
      network.goDown();
    });

    afterEach(async () => {
      await network.close();
    });

    async function runUntilItFailedToConnect(
      args: readonly string[],
      env: Readonly<Record<string, string>> = {},
    ): Promise<ChildProcess> {
      const child = run(args, { ...env, DATABASE_URL: url });
      const lines = linesOf(child);
      await eventually(() => {
        expect(lines.join()).toContain('database_connection_failed');
      });
      return child;
    }

    it('waits to start the api', async () => {
      const port = String(await findFreePort());
      await runUntilItFailedToConnect(['api'], { ...API_ENV, PORT: port });

      network.comeUp();

      await waitUntilReady(port);
    });

    it('waits to migrate', async () => {
      const migrate = await runUntilItFailedToConnect(['migrate']);

      network.comeUp();

      expect(await exitCodeOf(migrate)).toBe(0);
    });

    it('ends at once when it is told to stop', async () => {
      const worker = await runUntilItFailedToConnect(['sweeper', 'relay']);

      worker.kill('SIGTERM');

      expect(await once(worker, 'exit')).toEqual([null, 'SIGTERM']);
    });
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
