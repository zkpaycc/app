import type { PaymentEntity } from '@app/db';
import { encodeId } from '@zkpay/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import {
  arrivalAt,
  insertPayment,
  paymentOf,
  recordTransfers,
} from '../../../../test/payments.js';

interface Read {
  readonly digest: string;
  readonly checkout_url: string;
  readonly sequence: number;
  readonly transfers: readonly unknown[];
  readonly owner: { readonly deliveries_url: string };
}

describe('GET /v2/payments/{id}', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let other: TestMerchant;
  let payment: PaymentEntity;
  let id: string;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    [merchant, other] = [await api.openMerchant(), await api.openMerchant()];
    payment = await insertPayment(api.dataSource, { merchantId: merchant.id, referenceId: 'ORD-1' });
    id = encodeId(payment.idBytes);
  });

  afterAll(async () => {
    await api.close();
  });

  const read = (caller: Caller = api.anonymous, ofPayment = id) =>
    caller.get(`/v2/payments/${ofPayment}`);

  it('shows the payment to whoever has its id, with the page to pay it at', async () => {
    const shown = await bodyOf<Read>(read(), 200);

    expect(shown).toMatchObject({
      digest: payment.digest.toString('hex'),
      checkout_url: `https://pay.zkpay.cc/p/${id}`,
    });
    expect(shown).not.toHaveProperty('warnings');
  });

  it('has nothing to show for an id that nobody registered', async () => {
    const { idBytes } = paymentOf({});

    expect((await refusalOf(read(api.anonymous, encodeId(idBytes)), 404)).code).toBe('not_found');
  });

  it.each<[string, () => string]>([
    ['the digest alone', () => payment.digest.toString('hex')],
    ['the short code', () => payment.ref],
    ['a part of the id', () => id.slice(0, -1)],
  ])('needs the whole id, so not %s', async (_name, text) => {
    expect(await refusalOf(read(api.anonymous, text()), 400)).toMatchObject({
      code: 'invalid_key',
      param: 'id',
    });
  });

  describe('what only its owner may see', () => {
    it.each<[string, () => Caller]>([
      ['a sign-in', () => merchant.owner],
      ['a key of its mode', () => merchant.liveKey],
    ])('is shown to %s, and kept out of every cache', async (_name, caller) => {
      const answer = await read(caller()).expect(200);

      expect(answer.body).toMatchObject({ owner: { reference_id: 'ORD-1' } });
      expect(answer.headers['cache-control']).toBe('private, no-store');
    });

    it.each<[string, () => Caller]>([
      ['nobody', () => api.anonymous],
      ['a key of the other mode', () => merchant.testKey],
      ['another merchant', () => other.liveKey],
      ['the owner of another merchant', () => other.owner],
    ])('is not shown to %s', async (_name, caller) => {
      const answer = await read(caller()).expect(200);

      expect(answer.body).not.toHaveProperty('owner');
      expect(answer.headers['cache-control']).toBe('no-cache');
    });

    it('leads to the events of this payment alone', async () => {
      const second = await insertPayment(api.dataSource, { merchantId: merchant.id });
      for (const paid of [payment, second]) {
        await recordTransfers(api.dataSource, paid, arrivalAt(paid, { amount: '1' }));
      }
      const { owner } = await bodyOf<Read>(read(merchant.owner), 200);

      const events = await bodyOf<{ readonly data: readonly { readonly payment: string }[] }>(
        merchant.owner.get(owner.deliveries_url),
        200,
      );

      expect(new Set(events.data.map((event) => event.payment))).toEqual(new Set([id]));
    });
  });

  it('is sent again only when something changed', async () => {
    const { headers } = await read().expect(200);
    const readAgain = () => read().set('If-None-Match', headers['etag'] ?? '');
    await readAgain().expect(304);

    await recordTransfers(api.dataSource, payment, arrivalAt(payment, { amount: '1' }));

    const changed = await bodyOf<Read>(readAgain(), 200);
    expect(changed.sequence).toBe(payment.stateVersion + 1);
    expect(changed.transfers).toHaveLength(1);
  });
});
