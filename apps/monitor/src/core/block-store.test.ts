import { createHash } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import {
  MerchantEntity,
  TransferEntity,
  type PaymentEntity,
} from '@app/db';
import { createLogger } from '@app/domain';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NETWORK, USDC, insertPayment } from '../../../../test/payments.js';
import { openEmptyDatabase } from '../../../../test/stores.js';
import { SuiRecordReader } from '../adapters/sui/sui-records.js';
import type { BlockId } from './adapter.js';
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

  const settle = async (place: BlockId, status: 'confirmed' | 'dropped'): Promise<void> => {
    await store.settle(place, status, await store.pendingMoves(place));
  };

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
      providerName: 'node',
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
      { header: raw.header, ...(await processor.match(raw)) },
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
        candidates: [{ txHash: '0xa', source: 'log:0', payment, asset: USDC, amount }],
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
      }));

      await store.save({ ...paidIn(100n, 'old', 1n), candidates: unlisted.slice(60) }, at(1));
      const wanted = await store.leaveOutUnwanted({ candidates: unlisted, sweepFacts: [] });
      await store.save({ ...paidIn(101n, 'new', 1n), ...wanted }, at(2));

      const blocks = await dataSource.query<object[]>(
        'SELECT block_hash AS hash, count(*)::int AS transfers FROM transfers GROUP BY block_hash',
      );
      expect(blocks).toEqual([{ hash: 'new', transfers: 100 }]);
    });

    it('leaves a block that is not final for any other one', async () => {
      await store.save(paidIn(100n, 'old', 100n), at(2));
      await settle({ number: 100n, hash: 'old' }, 'dropped');
      await store.save(paidIn(101n, 'new', 60n), at(1));

      expect(await readRow()).toMatchObject({ hash: 'new', status: 'detected', pending: '60' });
    });
  });

  it('settles only the moves it is told, and none that is in another block by now', async () => {
    const payment = watched(await insertPayment(dataSource));
    const paid = (txHash: string) => ({ txHash, source: 'log:0', payment, asset: USDC, amount: 1n });
    const old = block(100n, 'old', { candidates: ['0xa', '0xb', '0xc'].map(paid) });
    await store.save(old, at(1));
    const [first, , third] = await store.pendingMoves(old.header);
    await store.save(block(101n, 'new', { candidates: [paid('0xc')] }), at(2));

    await store.settle(old.header, 'confirmed', [first, third].filter((move) => move !== undefined));

    expect(await dataSource.query('SELECT tx_hash, status FROM transfers ORDER BY tx_hash')).toEqual([
      { tx_hash: '0xa', status: 'confirmed' },
      { tx_hash: '0xb', status: 'detected' },
      { tx_hash: '0xc', status: 'detected' },
    ]);
  });

  describe('a sweep', () => {
    const insertForNewMerchant = async (
      change: Partial<PaymentEntity> = {},
    ): Promise<PaymentEntity> => {
      const { id: merchantId } = await dataSource
        .getRepository(MerchantEntity)
        .save({ displayName: 'Sweep Ltd' });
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

    const readConfirmedSweep = async (
      payment: PaymentEntity,
    ): Promise<TransferEntity | null> =>
      dataSource.getRepository(TransferEntity).findOneBy({
        digest: payment.digest,
        direction: 'sweep',
        match: 'swept',
        status: 'confirmed',
      });

    it('is confirmed for the merchant once its block is final', async () => {
      const payment = await insertForNewMerchant();

      await store.save(block(100n, 'old', sweepOf(payment)), at(1));
      expect(await readConfirmedSweep(payment)).toBeNull();

      await settle({ number: 100n, hash: 'old' }, 'confirmed');
      const confirmed = await readConfirmedSweep(payment);
      expect(confirmed).toMatchObject({
        digest: payment.digest,
        amount: '99',
        feeAmount: '1',
        status: 'confirmed',
      });
      expect(confirmed?.confirmedAt).not.toBeNull();
    });

    it('changes the payment when its transaction sweeps another payment after a reorg', async () => {
      const [before, after] = [await insertForNewMerchant(), await insertForNewMerchant()];

      await store.save(block(100n, 'old', sweepOf(before)), at(1));
      await store.save(block(100n, 'new', sweepOf(after)), at(2));
      await settle({ number: 100n, hash: 'new' }, 'confirmed');

      expect(await readConfirmedSweep(before)).toBeNull();
      expect(await readConfirmedSweep(after)).toMatchObject({
        digest: after.digest,
        status: 'confirmed',
      });
    });
  });
});
