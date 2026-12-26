import { createServer, type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from 'vitest';
import { findFreePort } from '../../../test/free-port.js';
import { UnreliableNetwork } from '../../../test/unreliable-network.js';
import { createAppDataSource } from './data-source.js';
import { isDatabaseOutage } from './database-outage.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const LIMITS = { connections: 1, longestConnectMs: 300, longestQueryMs: 300 };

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

  async function runOn(sql: string, meanwhile = (): void => {}): Promise<unknown> {
    const dataSource = await createAppDataSource(url, LIMITS).initialize();
    onTestFinished(() => dataSource.destroy());
    const error = errorOf(dataSource.query(sql));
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
    ['the connection breaks', () => runOn('SELECT pg_sleep(5)', () => { network.goDown(); })],
    ['a query gets no answer', () => runOn('SELECT 1', () => { network.forgetConnections(); })],
    ['a statement takes too long', () => runOn('SELECT pg_sleep(5)')],
    ['Postgres stops', () => runOn('SELECT pg_terminate_backend(pg_backend_pid())')],
  ])('is true when %s', async (_, fail) => {
    const error = await fail();

    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseOutage(error)).toBe(true);
  });

  it.each<[string, () => Promise<unknown>]>([
    ['a statement that Postgres refuses', () => runOn('SELECT 1 / 0')],
    ['a mistake in our code', () => Promise.resolve(new TypeError('x is not a function'))],
  ])('is false for %s', async (_, fail) => {
    const error = await fail();

    expect(error).toBeInstanceOf(Error);
    expect(isDatabaseOutage(error)).toBe(false);
  });
});
