import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { arrivalAt, insertPayment, recordTransfers, sweepOf } from '../../../test/payments.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import {
  DestinationEntity,
  MerchantActionEntity,
  MerchantEntity,
  PaymentEntity,
  viewPayments,
  type TransferEntity,
} from './index.js';

describe('viewPayments', () => {
  let dataSource: DataSource;
  let payment: PaymentEntity;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    payment = await insertPayment(dataSource);
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const inSecond = (second: number): Partial<TransferEntity> => ({
    amount: String(second),
    blockTime: new Date(Date.UTC(2026, 0, 1, 0, 0, second)),
  });

  const show = async (...payments: readonly PaymentEntity[]) => {
    const current = await Promise.all(
      payments.map(({ digest }) =>
        dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest }),
      ),
    );
    const viewed = await viewPayments(dataSource.manager, current);
    return viewed.map(({ view }) => view);
  };

  it('shows each payment with its own transfers, in the order asked for', async () => {
    const other = await insertPayment(dataSource);
    const unpaid = await insertPayment(dataSource);
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: '1' }));
    await recordTransfers(dataSource, other, arrivalAt(other, { amount: '2' }), sweepOf(other));

    expect(await show(unpaid, other, payment)).toMatchObject([
      { transfers: [], settlements: [] },
      { transfers: [{ amount: '2' }], settlements: [{ merchant_amount: '99' }] },
      { transfers: [{ amount: '1' }], settlements: [] },
    ]);
  });

  it('lists only the newest twenty of each kind, oldest first', async () => {
    const seconds = Array.from({ length: 25 }, (_, index) => index + 1);
    await recordTransfers(
      dataSource,
      payment,
      ...seconds.map((second) => arrivalAt(payment, inSecond(second))),
      ...seconds.map((second) => sweepOf(payment, inSecond(second))),
    );

    const [shown] = await show(payment);

    const newest = seconds.slice(5).map(String);
    expect(shown?.transfers.map(({ amount }) => amount)).toEqual(newest);
    expect(shown?.settlements.map((sweep) => sweep.merchant_amount)).toEqual(newest);
  });

  it('lists those written last of more than twenty in one block, whatever Postgres reads first', async () => {
    const amounts = Array.from({ length: 25 }, (_, index) => index + 1);
    await recordTransfers(
      dataSource,
      payment,
      ...amounts.map((amount) => arrivalAt(payment, { amount: String(amount) })),
      ...amounts.map((amount) => sweepOf(payment, { amount: String(amount) })),
    );

    const [viewed] = await dataSource.transaction(async (manager) => {
      await manager.query('SET LOCAL enable_indexscan = off');
      await manager.query('SET LOCAL enable_bitmapscan = off');
      return viewPayments(manager, [payment]);
    });

    const last = new Set(amounts.slice(5).map(String));
    expect(new Set(viewed?.view.transfers.map(({ amount }) => amount))).toEqual(last);
    expect(new Set(viewed?.view.settlements.map((sweep) => sweep.merchant_amount))).toEqual(last);
  });

  it('leaves out sweeps that are not final', async () => {
    await recordTransfers(dataSource, payment, sweepOf(payment, { status: 'detected' }));

    expect(await show(payment)).toMatchObject([{ settlements: [] }]);
  });

  describe('a payout wallet that the merchant retired', () => {
    const RETIRED_AT = new Date('2026-02-01T00:00:00Z');

    beforeEach(async () => {
      const { id: merchantId } = await dataSource
        .getRepository(MerchantEntity)
        .save({ displayName: 'Retired Ltd' });
      const action = await dataSource.getRepository(MerchantActionEntity).save({
        merchantId,
        account: `eip155:1:0x${'11'.repeat(20)}`,
        action: 'destination.set',
        params: {},
        origin: 'https://dashboard.example.com',
        signedText: 'test',
        signature: '0x',
      });
      payment = await insertPayment(dataSource, { merchantId });
      await dataSource.getRepository(DestinationEntity).insert({
        merchantId,
        network: payment.network,
        livemode: payment.livemode,
        destination: payment.destination,
        caip10: payment.destinationCaip10,
        activatedActionId: action.id,
        status: 'retired',
        updatedAt: RETIRED_AT,
      });
    });

    it('is marked on every payment that goes to it', async () => {
      expect(await show(payment)).toMatchObject([
        { destination_retired_at: '2026-02-01T00:00:00Z' },
      ]);
    });

    it.each(['active', 'replaced'])('is not marked once it is %s', async (status) => {
      await dataSource.getRepository(DestinationEntity).update({ status: 'retired' }, { status });

      expect(await show(payment)).toMatchObject([{ destination_retired_at: null }]);
    });

    it("is not marked on another merchant's payment to the same wallet", async () => {
      const { id: merchantId } = await dataSource
        .getRepository(MerchantEntity)
        .save({ displayName: 'Other Ltd' });

      expect(await show(await insertPayment(dataSource, { merchantId }))).toMatchObject([
        { destination_retired_at: null },
      ]);
    });
  });
});
