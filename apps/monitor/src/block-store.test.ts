import { createHash } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NETWORK, USDC, insertPayment } from '../../../test/payments.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import { BlockStore } from './block-store.js';
import type { ScannedBlock, WatchedPayment } from './families/adapter.js';
import { SuiRecordReader } from './families/sui-records.js';
import { WatchedPayments } from './watched-payments.js';

const SUI = 'sui:testnet';
const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

describe('BlockStore.save', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('stores a coin whose type is longer than an index entry can be, and the payment beside it', async () => {
    const deposit = `0x${'11'.repeat(32)}`;
    await insertPayment(dataSource, {
      family: 'sui',
      network: SUI,
      asset: `${SUI}/slip44:784`,
      watchAddress: deposit,
    });
    const argument = (_: unknown, index: number): string => {
      const noise = createHash('sha512').update(String(index)).digest('hex');
      return `0x${noise.slice(0, 64)}::coin::T${noise.slice(1)}`;
    };
    const longType = `0x2::pool::LP<${Array.from({ length: 32 }, argument).join(', ')}>`;
    const payments = new WatchedPayments({ family: 'sui', network: SUI, dataSource, registry });
    const gain = (coinType: string) => ({ address: deposit, coinType, amount: 100n });

    const block = await new SuiRecordReader(SUI, registry).read(
      {
        sequenceNumber: 8n,
        digest: 'digest-8',
        previousDigest: 'digest-7',
        time: new Date(),
        successful: [
          {
            digest: 'tx',
            sender: `0x${'22'.repeat(32)}`,
            balanceChanges: [gain(longType), gain('0x2::sui::SUI')],
            events: [],
          },
        ],
        denied: [],
      },
      payments,
    );
    await new BlockStore({ network: SUI, dataSource, registry }).save(block, at(0));

    expect(await dataSource.query('SELECT match FROM transfers ORDER BY match')).toEqual([
      { match: 'expected' },
      { match: 'unknown_asset' },
    ]);
  });

  describe('a transaction that is in a block of two forks', () => {
    let store: BlockStore;
    let payment: WatchedPayment;

    beforeEach(async () => {
      store = new BlockStore({ network: NETWORK, dataSource, registry });
      const { digest, network, asset, watchAddress, depositBytes } = await insertPayment(dataSource);
      payment = { digest, network, asset, address: watchAddress, addressBytes: depositBytes };
    });

    const paidIn = (number: bigint, hash: string, amount: bigint): ScannedBlock => ({
      header: { number, hash, parentHash: '0x0', parentNumber: number - 1n, time: at(0) },
      candidates: [{ txHash: '0xa', source: 'log:0', payment, asset: USDC, amount, method: 'log' }],
      sweepFacts: [],
    });

    const readRow = async (): Promise<object | undefined> => {
      const [row] = await dataSource.query<object[]>(
        `SELECT block_hash AS hash, transfers.amount::text, transfers.status, received_pending AS pending
         FROM transfers JOIN payments USING (digest)`,
      );
      return row;
    };

    it('follows the block that was read last, with the amount it has there', async () => {
      await store.save(paidIn(100n, 'old', 100n), at(1));
      await store.save(paidIn(101n, 'new', 60n), at(2));

      expect(await readRow()).toEqual({
        hash: 'new',
        amount: '60',
        status: 'detected',
        pending: '60',
      });
    });

    it('stays there when the block that was read before is stored after it', async () => {
      await store.save(paidIn(101n, 'new', 60n), at(2));
      await store.save(paidIn(100n, 'old', 100n), at(1));

      expect(await readRow()).toMatchObject({ hash: 'new', pending: '60' });
    });

    it('takes every unlisted transfer with it, and new ones only up to the limit', async () => {
      const unlisted = Array.from({ length: 120 }, (_, index) => ({
        txHash: `0x${String(index)}`,
        source: 'log:0',
        payment,
        asset: `${NETWORK}/erc20:0x${'ee'.repeat(20)}`,
        amount: 1n,
        method: 'log',
      }));

      await store.save({ ...paidIn(100n, 'old', 1n), candidates: unlisted.slice(60) }, at(1));
      await store.save({ ...paidIn(101n, 'new', 1n), candidates: unlisted }, at(2));

      const blocks = await dataSource.query<object[]>(
        'SELECT block_hash AS hash, count(*)::int AS transfers FROM transfers GROUP BY block_hash',
      );
      expect(blocks).toEqual([{ hash: 'new', transfers: 100 }]);
    });

    it('leaves a block that is not final for any other one', async () => {
      await store.save(paidIn(100n, 'old', 100n), at(2));
      await store.drop({ number: 100n, hash: 'old' });
      await store.save(paidIn(101n, 'new', 60n), at(1));

      expect(await readRow()).toMatchObject({ hash: 'new', status: 'detected', pending: '60' });
    });
  });
});
