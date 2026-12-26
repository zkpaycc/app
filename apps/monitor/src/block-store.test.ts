import { RegistryProvider } from '@app/chain';
import {
  MerchantEntity,
  createOwnerScope,
  listOwnerForwards,
  type ForwardFilter,
  type PaymentEntity,
} from '@app/db';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { NETWORK, USDC, insertPayment, openEmptyDatabase } from '../../../test/payments.js';
import { BlockStore } from './block-store.js';
import type { ScannedBlock, WatchedPayment } from './families/adapter.js';

describe('BlockStore', () => {
  let dataSource: DataSource;
  let store: BlockStore;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    const { client: registry } = new RegistryProvider({ nodeEnv: 'test' });
    store = new BlockStore({ network: NETWORK, dataSource, registry });
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const block = (hash: string, found: Partial<ScannedBlock>): ScannedBlock => ({
    header: { number: 100n, hash, parentHash: '0x0', parentNumber: 99n, time: new Date() },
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

  it('keeps money in a coin that we do not list, which belongs to no payment', async () => {
    const payment = watched(await insertPayment(dataSource));
    const asset = `${NETWORK}/erc20:0x${'ee'.repeat(20)}`;

    await store.save(
      block('0x1', {
        candidates: [
          { txHash: '0xa', source: 'log:0', payment, asset, amount: 5n, internal: false, method: 'log' },
        ],
      }),
    );

    expect(await dataSource.query('SELECT asset, amount, digest FROM transfers')).toEqual([
      { asset, amount: '5', digest: null },
    ]);
  });

  describe('a sweep', () => {
    const insertForNewMerchant = async (
      change: Partial<PaymentEntity> = {},
    ): Promise<PaymentEntity> => {
      const { id: merchantId } = await dataSource.getRepository(MerchantEntity).save({});
      return insertPayment(dataSource, { merchantId, ...change });
    };

    const sweepOf = (payment: PaymentEntity): Partial<ScannedBlock> => ({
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

      await store.save(block('0x1', sweepOf(payment)));
      expect(await listForwardsTo(payment)).toEqual([]);

      await store.confirm({ number: 100n, hash: '0x1' });
      expect(await listForwardsTo(payment)).toEqual([payment.digest]);
    });

    it('has the mode of its payment', async () => {
      const payment = await insertForNewMerchant({ livemode: false });

      await store.save(block('0x1', sweepOf(payment)));
      await store.confirm({ number: 100n, hash: '0x1' });

      expect(await listForwardsTo(payment, { livemode: false })).toEqual([payment.digest]);
      expect(await listForwardsTo(payment, { livemode: true })).toEqual([]);
    });

    it('changes the merchant when its transaction sweeps another payment after a reorg', async () => {
      const [before, after] = [await insertForNewMerchant(), await insertForNewMerchant()];

      await store.save(block('0x1', sweepOf(before)));
      await store.save(block('0x2', sweepOf(after)));
      await store.confirm({ number: 100n, hash: '0x2' });

      expect(await listForwardsTo(before)).toEqual([]);
      expect(await listForwardsTo(after)).toEqual([after.digest]);
    });
  });
});
