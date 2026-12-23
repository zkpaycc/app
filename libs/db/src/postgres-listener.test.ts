import { createLogger } from '@app/domain';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PostgresListener } from './postgres-listener.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const CHANNEL = 'listener_test';
const WAIT = { timeout: 10_000 };

describe('PostgresListener', () => {
  let admin: Client;
  let listener: PostgresListener | undefined;
  let received: string[];
  let connects: number;

  const listen = async (connectionString = DATABASE_URL): Promise<PostgresListener> => {
    listener = new PostgresListener({
      connectionString,
      channel: CHANNEL,
      logger: createLogger('monitor', { minLevel: 'error' }),
      onNotification: (payload) => received.push(payload),
      onListening: () => {
        connects += 1;
      },
      retryDelayMs: 20,
    });
    await listener.start();
    return listener;
  };

  const notify = (payload: string): Promise<unknown> =>
    admin.query('SELECT pg_notify($1, $2)', [CHANNEL, payload]);

  const dropListeners = (): Promise<unknown> =>
    admin.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
       WHERE datname = current_database() AND query = $1`,
      [`LISTEN "${CHANNEL}"`],
    );

  beforeEach(async () => {
    admin = new Client({ connectionString: DATABASE_URL });
    await admin.connect();
    received = [];
    connects = 0;
  });

  afterEach(async () => {
    listener?.stop();
    await admin.end();
  });

  it('receives notifications again after its connection was cut', async () => {
    await listen();
    await notify('before');
    await vi.waitFor(() => {
      expect(received).toEqual(['before']);
    }, WAIT);

    await dropListeners();
    await vi.waitFor(() => {
      expect(connects).toBe(2);
    }, WAIT);
    await notify('after');

    await vi.waitFor(() => {
      expect(received).toEqual(['before', 'after']);
    }, WAIT);
  });

  it('keeps trying when the first connection fails', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect');
    connect.mockRejectedValueOnce(new Error('connection refused'));

    await listen();
    expect(connects).toBe(0);

    await vi.waitFor(() => {
      expect(connects).toBe(1);
    }, WAIT);
    connect.mockRestore();
  });

  it('does not connect again once it is stopped', async () => {
    const stopped = await listen();

    stopped.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(connects).toBe(1);
  });

  it('does not connect again when it is stopped between two attempts', async () => {
    const connect = vi.spyOn(Client.prototype, 'connect');
    connect.mockRejectedValueOnce(new Error('connection refused'));

    const waiting = await listen();
    waiting.stop();
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(connects).toBe(0);
    connect.mockRestore();
  });
});
