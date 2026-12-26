import { readFileSync } from 'node:fs';
import { createLogger } from '@app/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { DatabaseUnreachableError } from './database-outage.js';
import { LONGEST_WAIT_MS, waitForDatabase } from './wait-for-database.js';

vi.mock('node:timers/promises', () => import('../../../test/virtual-time.js'));

function timesToStart(): number[] {
  const terraform = readFileSync(
    new URL('../../../terraform/modules/gcp/compute/main.tf', import.meta.url),
    'utf8',
  );
  const probes = terraform.matchAll(
    /startup_probe \{.*?period_seconds\s*=\s*(\d+).*?failure_threshold\s*=\s*(\d+)/gs,
  );
  return Array.from(probes, ([, seconds, failures]) => Number(seconds) * Number(failures) * 1_000);
}

describe('waitForDatabase', () => {
  const log = vi.fn();
  const logger = createLogger('test', { sink: (line) => void log(JSON.parse(line)) });
  let network: UnreliableNetwork;
  let url: string;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['performance'] });
    ({ network, url } = await UnreliableNetwork.before(DATABASE_URL));
  });

  afterEach(async () => {
    vi.useRealTimers();
    log.mockReset();
    await network.close();
  });

  it('tries again until it can connect, and logs why it could not', async () => {
    network.goDown();
    log.mockImplementationOnce(() => {
      network.comeUp();
    });

    await waitForDatabase(url, logger);

    const reason = expect.stringMatching(/ECONNRESET|terminated unexpectedly/) as string;
    expect(log.mock.calls).toMatchObject([
      [{ message: 'database_connection_failed', error: { message: reason } }],
    ]);
  });

  it('gives up after three minutes', async () => {
    network.goDown();
    const start = performance.now();

    await expect(waitForDatabase(url, logger)).rejects.toThrow(DatabaseUnreachableError);

    expect(performance.now() - start).toBe(180_000);
  });

  it('gets that much time from the startup probe of the api, the monitor and the worker', () => {
    const times = timesToStart();

    expect(times).toHaveLength(3);
    expect(Math.min(...times)).toBeGreaterThanOrEqual(LONGEST_WAIT_MS);
  });

  it('does not wait when Postgres refuses the connection for good', async () => {
    const wrong = new URL(url);
    wrong.pathname = '/no_such_database';

    await expect(waitForDatabase(wrong.href, logger)).rejects.toThrow('does not exist');

    expect(log).not.toHaveBeenCalled();
  });
});
