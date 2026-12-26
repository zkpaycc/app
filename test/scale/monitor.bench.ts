import { PaymentEntity, createAppDataSource } from '@app/db';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ScannedBlock } from '../../apps/monitor/src/families/adapter.js';
import { DATABASE_URL } from '../stores.js';
import { DONATIONS } from './history.js';
import {
  blockThatPays,
  blockThatSweeps,
  registerPayments,
  saveAndConfirm,
  times,
} from './traffic.js';

describe('the monitor after a year of payments', () => {
  const dataSource = createAppDataSource(DATABASE_URL);

  beforeAll(async () => {
    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it.for([
    { count: 200, iterations: 20, limit: 1_000 },
    { count: 2_000, iterations: 5, limit: 10_000 },
  ])('records a block that pays $count payments', async ({ count, iterations, limit }, { bench }) => {
    let payments: PaymentEntity[] = [];
    let block: ScannedBlock;
    const { latency } = await bench(
      `block with ${String(count)} payments`,
      {
        beforeEach: async () => {
          payments = await registerPayments(dataSource, count);
          block = blockThatPays(payments);
        },
        afterEach: () => saveAndConfirm(dataSource, blockThatSweeps(payments)),
      },
      () => saveAndConfirm(dataSource, block),
    ).run(times(iterations));

    expect(latency.p75).toBeLessThan(limit);
  });

  it('records one more donation to a payment that got thousands, and its sweep', async ({ bench }) => {
    const payment = await dataSource.manager.findOneByOrFail(PaymentEntity, {
      referenceId: DONATIONS,
    });
    const donation = await bench(
      'one more donation',
      { afterEach: () => saveAndConfirm(dataSource, blockThatSweeps([payment])) },
      () => saveAndConfirm(dataSource, blockThatPays([payment])),
    ).run(times(20));
    const sweep = await bench(
      'one more sweep of them',
      { beforeEach: () => saveAndConfirm(dataSource, blockThatPays([payment])) },
      () => saveAndConfirm(dataSource, blockThatSweeps([payment])),
    ).run(times(20));

    expect(donation.latency.p75).toBeLessThan(100);
    expect(sweep.latency.p75).toBeLessThan(1_000);
  });

  it('records a block that sweeps 200 payments', async ({ bench }) => {
    let block: ScannedBlock;
    const { latency } = await bench(
      'block with 200 sweeps',
      {
        beforeEach: async () => {
          const payments = await registerPayments(dataSource, 200);
          await saveAndConfirm(dataSource, blockThatPays(payments));
          block = blockThatSweeps(payments);
        },
      },
      () => saveAndConfirm(dataSource, block),
    ).run(times(20));

    expect(latency.p75).toBeLessThan(1_000);
  });
});
