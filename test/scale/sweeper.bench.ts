import { randomBytes } from 'node:crypto';
import { createAppDataSource, type PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SweepStore, type DueBalance } from '../../apps/sweeper/src/sweep-store.js';
import { ETH, NETWORK, USDC } from '../payments.js';
import {
  blockThatPays,
  blockThatSweeps,
  registerPayments,
  saveAndConfirm,
  times,
} from './traffic.js';

const DUE = 5_000;
const PER_PASS = 50;

describe('the sweeper after a year of payments', () => {
  const dataSource = createAppDataSource(process.env['DATABASE_URL'] ?? '');
  const store = new SweepStore(dataSource, NETWORK, createLogger('test', { sink: () => {} }));
  let due: PaymentEntity[];

  beforeAll(async () => {
    await dataSource.initialize();
    due = await registerPayments(dataSource, DUE);
    await saveAndConfirm(dataSource, blockThatPays(due));
  });

  afterAll(async () => {
    await saveAndConfirm(dataSource, blockThatSweeps(due));
    await dataSource.destroy();
  });

  function listDue(): Promise<DueBalance[]> {
    return store.listDue({
      thresholds: new Map([
        [USDC, 1_000_000n],
        [ETH, 500_000_000_000_000n],
      ]),
      anchors: due.slice(0, 1).map(({ anchor }) => anchor),
      limit: PER_PASS,
    });
  }

  it('finds whose turn it is', async ({ bench }) => {
    const { latency } = await bench('list 50 of 5,000 due', async () => {
      expect(await listDue()).toHaveLength(PER_PASS);
    }).run(times(200));

    expect(latency.p75).toBeLessThan(50);
  });

  it('claims balances and lets go of them once they are swept', async ({ bench }) => {
    let balances: DueBalance[] = [];
    const { latency } = await bench(
      'claim and release 50',
      {
        beforeEach: async () => {
          balances = await listDue();
        },
      },
      async () => {
        const txHash = `0x${randomBytes(32).toString('hex')}`;
        const signed = { signerAddress: '0x0f', rawTx: randomBytes(10_000), txHash, feeCap: '1' };
        const transaction = await store.reserve(signed, balances);
        await store.settle([transaction], { txHash });
      },
    ).run(times(40));

    expect(latency.p75).toBeLessThan(500);
  });
});
