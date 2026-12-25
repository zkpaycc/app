import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  arrivalAt,
  insertPayment,
  openEmptyDatabase,
  recordTransfers,
  sweepOf,
} from '../../../../test/payments.js';
import { MerchantEntity, type PaymentEntity } from '../entities/index.js';
import {
  createOwnerScope,
  getOwnerPaymentByDigest,
  listOwnerForwards,
  listOwnerPayments,
  type OwnerScope,
} from './index.js';

describe('what a merchant can read', () => {
  let dataSource: DataSource;
  let live: PaymentEntity;
  let test: PaymentEntity;
  let foreign: PaymentEntity;
  let scopes: Record<'liveKey' | 'testKey' | 'session', OwnerScope>;

  const insertForwarded = async (merchantId: string, livemode: boolean): Promise<PaymentEntity> => {
    const payment = await insertPayment(dataSource, { merchantId, livemode });
    await recordTransfers(dataSource, payment, arrivalAt(payment), sweepOf(payment));
    return payment;
  };

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    const [own, other] = await dataSource.getRepository(MerchantEntity).save([{}, {}]);
    const merchantId = own?.id ?? '';
    live = await insertForwarded(merchantId, true);
    test = await insertForwarded(merchantId, false);
    foreign = await insertForwarded(other?.id ?? '', true);
    scopes = {
      liveKey: createOwnerScope({ merchantId, role: null, via: 'api_key', testMode: false }),
      testKey: createOwnerScope({ merchantId, role: null, via: 'api_key', testMode: true }),
      session: createOwnerScope({ merchantId, role: 'owner', via: 'session' }),
    };
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it.each<[keyof typeof scopes, () => PaymentEntity[]]>([
    ['liveKey', () => [live]],
    ['testKey', () => [test]],
    ['session', () => [test, live]],
  ])('with a %s is only their own', async (name, listVisible) => {
    const scope = scopes[name];
    const visible = listVisible().map(({ digest }) => digest);

    const payments = await listOwnerPayments(dataSource.manager, scope);
    expect(payments.data.map(({ digest }) => digest)).toEqual(visible);

    const forwards = await listOwnerForwards(dataSource.manager, scope);
    expect(forwards.data).toHaveLength(visible.length);

    for (const { digest } of [live, test, foreign]) {
      const payment = await getOwnerPaymentByDigest(dataSource.manager, scope, digest);
      expect(payment !== null).toBe(visible.some((other) => other.equals(digest)));
    }
  });

  it('says what each forward was worth', async () => {
    const forwards = await listOwnerForwards(dataSource.manager, scopes.liveKey);

    expect(forwards.data).toMatchObject([
      { gross_amount: '100', fee_amount: '1', net_amount: '99' },
    ]);
  });
});
