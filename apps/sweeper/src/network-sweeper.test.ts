import { createRedisClient, type PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { setTimeout as wait } from '../../../test/fast-timers.js';
import {
  NETWORK,
  arrivalAt,
  insertPayment,
  openEmptyDatabase,
  recordTransfers,
} from '../../../test/payments.js';
import { SweepEconomics } from './economics.js';
import type { CanSign, SweepExecutor } from './executors/contract.js';
import { NetworkSweeper } from './network-sweeper.js';
import { SweepLease } from './sweep-lease.js';
import { SweepStore, type DueBalance } from './sweep-store.js';

vi.mock('node:timers/promises', () => import('../../../test/fast-timers.js'));

const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const LEASE_KEY = `zkpay:lease:sweeper:${NETWORK}`;
const WORTH_A_SWEEP = '2000000';

describe('NetworkSweeper', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let payment: PaymentEntity;
  let logs: { readonly message: string }[];
  let sweeper: NetworkSweeper;

  const trackInFlight = vi.fn<SweepExecutor['trackInFlight']>();
  const sweep = vi.fn<SweepExecutor['sweep']>();

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = createRedisClient(REDIS_URL);
  });

  beforeEach(async () => {
    await redis.flushdb();
    await dataSource.query('TRUNCATE payments, operator_txs CASCADE');
    payment = await insertPayment(dataSource);
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: WORTH_A_SWEEP }));
    trackInFlight.mockReset().mockResolvedValue(50);
    sweep.mockReset().mockResolvedValue(undefined);
    logs = [];
    sweeper = createSweeper();
  });

  afterAll(async () => {
    await Promise.all([redis.quit(), dataSource.destroy()]);
  });

  function createSweeper(): NetworkSweeper {
    const logger = createLogger('test', {
      sink: (line) => logs.push(JSON.parse(line) as (typeof logs)[number]),
    });
    const registry = createRegistryClient(getSnapshot());
    return new NetworkSweeper({
      network: NETWORK,
      store: new SweepStore(dataSource, NETWORK, logger),
      economics: new SweepEconomics({ network: NETWORK, registry, redis, margin: 1.5 }),
      lease: new SweepLease(redis, NETWORK, 'ours'),
      executor: { trackInFlight, sweep },
      anchors: [payment.anchor],
      pollMs: 5_000,
      logger,
    });
  }

  function holdPass(): { readonly started: Promise<CanSign>; readonly finish: () => void } {
    const started = Promise.withResolvers<CanSign>();
    const finished = Promise.withResolvers<number>();
    trackInFlight.mockImplementation((canSign) => {
      started.resolve(canSign);
      return finished.promise;
    });
    return {
      started: started.promise,
      finish: () => {
        finished.resolve(50);
      },
    };
  }

  describe('a pass', () => {
    it('hands over the balances that are due', async () => {
      await sweeper.runPassOnce();

      expect(sweep.mock.calls.map(([balances]) => balances)).toEqual([
        [expect.objectContaining<Partial<DueBalance>>({ digest: payment.digest })],
      ]);
    });

    it('takes on no more balances than there is room for', async () => {
      const other = await insertPayment(dataSource);
      await recordTransfers(dataSource, other, arrivalAt(other, { amount: WORTH_A_SWEEP }));

      trackInFlight.mockResolvedValue(1);
      await sweeper.runPassOnce();
      trackInFlight.mockResolvedValue(0);
      await sweeper.runPassOnce();

      expect(sweep.mock.calls.map(([balances]) => balances.length)).toEqual([1]);
    });

    it('does nothing while another sweeper has the network', async () => {
      await redis.set(LEASE_KEY, 'theirs');

      await sweeper.runPassOnce();

      expect(trackInFlight).not.toHaveBeenCalled();
    });

    it('may sign as long as it has the lease', async () => {
      const pass = holdPass();
      const running = sweeper.runPassOnce();
      const canSign = await pass.started;
      expect(canSign()).toBe(true);

      const clock = vi.spyOn(performance, 'now').mockReturnValue(performance.now() + 31_000);
      expect(canSign()).toBe(false);

      clock.mockRestore();
      pass.finish();
      await running;
    });
  });

  describe('while it runs', () => {
    it('has started before its first pass is over', async () => {
      const pass = holdPass();
      sweeper.start();
      await pass.started;

      pass.finish();
      await sweeper.stop();
    });

    it('goes on after a pass that failed, and says why', async () => {
      trackInFlight.mockRejectedValueOnce(new Error('no node answers'));
      sweeper.start();

      await vi.waitFor(() => {
        expect(sweep).toHaveBeenCalled();
      });
      await sweeper.stop();

      expect(logs).toContainEqual(
        expect.objectContaining({
          message: 'sweep_pass_failed',
          error: expect.objectContaining({ message: 'no node answers' }) as unknown,
        }),
      );
    });

    it('keeps the lease however long a pass takes', async () => {
      const pass = holdPass();
      sweeper.start();
      await pass.started;
      await redis.pexpire(LEASE_KEY, 5_000);

      await vi.waitFor(async () => {
        expect(await redis.pttl(LEASE_KEY)).toBeGreaterThan(5_000);
      });

      pass.finish();
      await sweeper.stop();
    });
  });

  describe('when it is asked to stop', () => {
    it('signs nothing more, and keeps the lease until the running pass is over', async () => {
      const pass = holdPass();
      sweeper.start();
      const canSign = await pass.started;

      const stopped = sweeper.stop();
      await wait(50_000);
      expect(canSign()).toBe(false);
      expect(await redis.get(LEASE_KEY)).toBe('ours');

      pass.finish();
      await stopped;
      expect(sweep).not.toHaveBeenCalled();
      expect(await redis.get(LEASE_KEY)).toBeNull();
    });
  });
});
