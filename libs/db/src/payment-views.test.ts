import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  arrivalAt,
  insertPayment,
  openEmptyDatabase,
  recordTransfers,
  sweepOf,
} from '../../../test/payments.js';
import {
  DestinationEntity,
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

  it('leaves out money that a sweep moved and sweeps that are not final', async () => {
    await recordTransfers(
      dataSource,
      payment,
      arrivalAt(payment, { match: 'internal' }),
      sweepOf(payment, { status: 'detected' }),
    );

    expect(await show(payment)).toMatchObject([{ transfers: [], settlements: [] }]);
  });

  describe('a payout wallet that the merchant retired', () => {
    beforeEach(async () => {
      const { id: merchantId } = await dataSource.getRepository(MerchantEntity).save({});
      payment = await insertPayment(dataSource, { merchantId });
      await pinWallet('retired', '2026-02-01T00:00:00Z');
    });

    const pinWallet = (status: string, updatedAt: string): Promise<unknown> =>
      dataSource.getRepository(DestinationEntity).insert({
        merchantId: payment.merchantId ?? '',
        family: payment.family,
        destination: payment.destination,
        caip10: payment.destinationCaip10,
        ownerSignature: '0x',
        status,
        updatedAt: new Date(updatedAt),
      });

    it('is marked on every payment that goes to it', async () => {
      expect(await show(payment)).toMatchObject([
        { destination_retired_at: '2026-02-01T00:00:00Z' },
      ]);
    });

    it.each(['active', 'replaced'])('is not marked once it is %s', async (status) => {
      await pinWallet(status, '2026-02-02T00:00:00Z');

      expect(await show(payment)).toMatchObject([{ destination_retired_at: null }]);
    });

    it('is marked again when the merchant retires it a second time', async () => {
      await pinWallet('active', '2026-02-02T00:00:00Z');
      await dataSource
        .getRepository(DestinationEntity)
        .update({ status: 'active' }, { status: 'retired', updatedAt: '2026-02-03T00:00:00Z' });

      expect(await show(payment)).toMatchObject([
        { destination_retired_at: '2026-02-03T00:00:00Z' },
      ]);
    });

    it("is not marked on another merchant's payment to the same wallet", async () => {
      const { id: merchantId } = await dataSource.getRepository(MerchantEntity).save({});

      expect(await show(await insertPayment(dataSource, { merchantId }))).toMatchObject([
        { destination_retired_at: null },
      ]);
    });
  });
});
