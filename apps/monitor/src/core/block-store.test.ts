import { createHash } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import {
  MerchantEntity,
  createOwnerScope,
  listOwnerForwards,
  type ForwardFilter,
  type PaymentEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NETWORK, USDC, insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { SuiRecordReader } from '../adapters/sui/sui-records.js';
import { BlockProcessor, type MatchedBlock } from './block-processor.js';
import { BlockStore } from './block-store.js';
import { WatchedPayments, type WatchedPayment } from './watched-payments.js';

const SUI = 'sui:testnet';
const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

describe('BlockStore', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;
  let store: BlockStore;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    store = new BlockStore({ network: NETWORK, dataSource, registry });
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const block = (number: bigint, hash: string, found: Partial<MatchedBlock>): MatchedBlock => ({
    header: { number, hash, parentHash: '0x0', parentNumber: number - 1n, time: at(0) },
    candidates: [],
    sweepFacts: [],
    ...found,
  });

  const watched = (payment: PaymentEntity): WatchedPayment => ({
    digest: payment.digest,
    network: payment.network,
    asset: payment.asset,
    address: payment.watchAddress,
    addressBytes: payment.depositBytes,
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

    const raw = new SuiRecordReader(SUI, registry).read({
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
    });
    const processor = new BlockProcessor({
      payments,
      logger: createLogger('test', { sink: () => undefined }),
    });
    await new BlockStore({ network: SUI, dataSource, registry }).save(
      await processor.match(raw),
      at(0),
    );

    expect(await dataSource.query('SELECT match FROM transfers ORDER BY match')).toEqual([
      { match: 'expected' },
      { match: 'unknown_asset' },
    ]);
  });

  describe('a transaction that is in a block of two forks', () => {
    let payment: WatchedPayment;

    beforeEach(async () => {
      payment = watched(await insertPayment(dataSource));
    });

    const paidIn = (number: bigint, hash: string, amount: bigint): MatchedBlock =>
      block(number, hash, {
        candidates: [{ txHash: '0xa', source: 'log:0', payment, asset: USDC, amount, method: 'log' }],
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

  describe('a sweep', () => {
    const insertForNewMerchant = async (
      change: Partial<PaymentEntity> = {},
    ): Promise<PaymentEntity> => {
      const { id: merchantId } = await dataSource.getRepository(MerchantEntity).save({});
      return insertPayment(dataSource, { merchantId, ...change });
    };

    const sweepOf = (payment: PaymentEntity): Partial<MatchedBlock> => ({
      sweepFacts: [
        {
          txHash: '0xa',
          source: 'log:0',
          payment: watched(payment),
          asset: USDC,
          kind: 'swept',
          merchantAmount: 99n,
          feeAmount: 1n,
        },
      ],
    });

    const listForwardsTo = async (
      { merchantId }: PaymentEntity,
      filter: ForwardFilter = {},
    ): Promise<Buffer[]> => {
      const scope = createOwnerScope({ merchantId: merchantId ?? '', role: 'owner', via: 'session' });
      const { rows } = await listOwnerForwards(dataSource.manager, scope, filter, { limit: 10 });
      return rows.flatMap(({ payments }) => payments.map(({ digest }) => digest));
    };

    it('is a forward of the merchant once its block is final', async () => {
      const payment = await insertForNewMerchant();

      await store.save(block(100n, 'old', sweepOf(payment)), at(1));
      expect(await listForwardsTo(payment)).toEqual([]);

      await store.confirm({ number: 100n, hash: 'old' });
      expect(await listForwardsTo(payment)).toEqual([payment.digest]);
    });

    it('has the mode of its payment', async () => {
      const payment = await insertForNewMerchant({ livemode: false });

      await store.save(block(100n, 'old', sweepOf(payment)), at(1));
      await store.confirm({ number: 100n, hash: 'old' });

      expect(await listForwardsTo(payment, { livemode: false })).toEqual([payment.digest]);
      expect(await listForwardsTo(payment, { livemode: true })).toEqual([]);
    });

    it('changes the merchant when its transaction sweeps another payment after a reorg', async () => {
      const [before, after] = [await insertForNewMerchant(), await insertForNewMerchant()];

      await store.save(block(100n, 'old', sweepOf(before)), at(1));
      await store.save(block(100n, 'new', sweepOf(after)), at(2));
      await store.confirm({ number: 100n, hash: 'new' });

      expect(await listForwardsTo(before)).toEqual([]);
      expect(await listForwardsTo(after)).toEqual([after.digest]);
    });
  });
});
