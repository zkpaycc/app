import { createLogger } from '@app/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DATABASE_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { DatabaseUnreachableError } from './database-outage.js';
import { waitForDatabase } from './wait-for-database.js';

vi.mock('node:timers/promises', () => import('../../../test/virtual-time.js'));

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

    expect(log.mock.calls).toMatchObject([
      [{ message: 'database_connection_failed', error: { code: 'ECONNRESET' } }],
    ]);
  });

  it('gives up after three minutes', async () => {
    network.goDown();
    const start = performance.now();

    await expect(waitForDatabase(url, logger)).rejects.toThrow(DatabaseUnreachableError);

    expect(performance.now() - start).toBe(180_000);
  });

  it('does not wait when Postgres refuses the connection for good', async () => {
    const wrong = new URL(url);
    wrong.pathname = '/no_such_database';

    await expect(waitForDatabase(wrong.href, logger)).rejects.toThrow('does not exist');

    expect(log).not.toHaveBeenCalled();
  });
});
