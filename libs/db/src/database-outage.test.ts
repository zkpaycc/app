import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { findFreePort } from '../../../test/free-port.js';
import { DATABASE_URL } from '../../../test/stores.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { createAppDataSource } from './data-source.js';
import { isDatabaseOutage } from './database-outage.js';

const LIMITS = { connections: 1, longestConnectMs: 300, longestQueryMs: 300 };

interface Conditions {
  readonly parameters?: unknown[];
  readonly meanwhile?: () => void;
}

describe('isDatabaseOutage', () => {
  let network: UnreliableNetwork;
  let url: string;

  beforeEach(async () => {
    ({ network, url } = await UnreliableNetwork.before(DATABASE_URL));
  });

  afterEach(async () => {
    await network.close();
  });

  const errorOf = (work: Promise<unknown>): Promise<unknown> =>
    work.then(
      () => null,
      (error: unknown) => error,
    );

  async function runOn(
    sql: string,
    { parameters = [], meanwhile = () => {} }: Conditions = {},
  ): Promise<unknown> {
    const dataSource = await createAppDataSource(url, LIMITS).initialize();
    onTestFinished(() => dataSource.destroy());
    const error = errorOf(dataSource.query(sql, parameters));
    meanwhile();
    return error;
  }

  const connectTo = (port: number): Promise<unknown> =>
    errorOf(createAppDataSource(`postgresql://zkpay@127.0.0.1:${String(port)}/zkpay`, LIMITS).initialize());

  async function connectToSilentServer(): Promise<unknown> {
    const silent = createServer(() => {}).listen(0, '127.0.0.1');
    onTestFinished(() => void silent.close());
    await new Promise((resolve) => silent.once('listening', resolve));
    return connectTo((silent.address() as AddressInfo).port);
  }

  it.each<[string, () => Promise<unknown>]>([
    ['nobody listens', async () => connectTo(await findFreePort())],
    ['the server takes the connection and stays silent', connectToSilentServer],
    [
      'the connection breaks',
      () => runOn('SELECT pg_sleep(5)', { meanwhile: () => { network.goDown(); } }),
    ],
    [
      'a query gets no answer',
      () => runOn('SELECT 1', { meanwhile: () => { network.forgetConnections(); } }),
    ],
    ['a statement takes too long', () => runOn('SELECT pg_sleep(5)')],
    ['Postgres stops', () => runOn('SELECT pg_terminate_backend(pg_backend_pid())')],
  ])('is true when %s', async (_, fail) => {
    const error = await fail();

    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseOutage(error)).toBe(true);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a statement that Postgres refuses', () => runOn('SELECT 1 / 0')],
    [
      'a value that cannot be sent',
      () => runOn('SELECT $1::jsonb', { parameters: [{ amount: 1n }] }),
    ],
    ['a mistake in our code', () => Promise.resolve(new TypeError('x is not a function'))],
  ])('is false for %s', async (_, fail) => {
    const error = await fail();

    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseOutage(error)).toBe(false);
  });
});
