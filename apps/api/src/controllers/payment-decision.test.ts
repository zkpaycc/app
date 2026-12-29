import { PaymentEntity } from '@app/db';
import { encodeId } from '@zkpay/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import { insertPayment } from '../../../../test/payments.js';

interface Decided {
  readonly status: string;
  readonly owner: { readonly resolution: string | null };
}

describe('POST /v2/payments/{id}/resolution', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let payment: PaymentEntity;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
    payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
  });

  afterAll(async () => {
    await api.close();
  });

  const send = (decision: Body, caller: Caller = merchant.owner, { idBytes } = payment) =>
    caller.post(`/v2/payments/${encodeId(idBytes)}/resolution`, decision);

  const decide = (decision: Body, caller?: Caller): Promise<Decided> =>
    bodyOf<Decided>(send(decision, caller), 200);

  const readBack = async ({ digest } = payment): Promise<Partial<PaymentEntity>> => {
    const { resolution, status } = await api.dataSource
      .getRepository(PaymentEntity)
      .findOneByOrFail({ digest });
    return { resolution, status };
  };

  it.each([
    [{ resolution: 'marked_paid' }],
    [{ resolution: 'ignored' }],
  ])('stores %j', async (decision) => {
    const { owner } = await decide(decision);

    expect(owner).toMatchObject({ resolution: decision.resolution });
    expect(await readBack()).toMatchObject({ resolution: decision.resolution });
  });

  it.each([
    ['marked_paid', { resolution: 'marked_paid' }],
    [null, { resolution: null }],
  ])('replaces an earlier decision by %s', async (resolution, stored) => {
    await decide({ resolution: 'ignored' });

    await decide({ resolution });

    expect(await readBack()).toMatchObject(stored);
  });

  it.each<[Body, string]>([
    [{}, 'resolution'],
    [{ resolution: 'lost' }, 'resolution'],
    [{ resolution: 'refunded' }, 'resolution'],
    [{ resolution: true }, 'resolution'],
    [{ resolution: 'marked_paid', refund_tx_hash: `0x${'cd'.repeat(32)}` }, 'refund_tx_hash'],
  ])('refuses %j and changes nothing', async (decision, param) => {
    expect(await refusalOf(send(decision), 400)).toMatchObject({ code: 'invalid_request', param });
    expect(await readBack()).toMatchObject({ resolution: null });
  });

  it('can be sent with an API key of the same mode', async () => {
    const { owner } = await decide({ resolution: 'ignored' }, merchant.liveKey);
    expect(owner).toMatchObject({ resolution: 'ignored' });
  });

  it.each<[string, () => Promise<[Caller, PaymentEntity]>]>([
    ['another merchant', async () => [(await api.openMerchant()).owner, payment]],
    ['a key of the other mode', () => Promise.resolve([merchant.testKey, payment])],
    [
      'the merchant, for a payment that belongs to nobody',
      async () => [merchant.owner, await insertPayment(api.dataSource)],
    ],
  ])('finds nothing for %s', async (_caller, open) => {
    const [caller, target] = await open();

    const refusal = await refusalOf(send({ resolution: 'ignored' }, caller, target), 404);

    expect(refusal).toMatchObject({ code: 'not_found' });
    expect(await readBack(target)).toMatchObject({ resolution: null });
  });

  it('keeps what the monitor writes at the same moment', async () => {
    const [answer] = await sendDuring(
      api.dataSource,
      (manager) => manager.update(PaymentEntity, { digest: payment.digest }, { status: 'paid' }),
      [() => send({ resolution: 'marked_paid' })],
    );

    expect(answer?.status).toBe(200);
    expect(await readBack()).toMatchObject({ status: 'paid', resolution: 'marked_paid' });
  });

  it('needs the whole id of the payment', async () => {
    const digest = payment.digest.toString('hex');
    const refusal = await refusalOf(
      merchant.owner.post(`/v2/payments/${digest}/resolution`, { resolution: 'ignored' }),
      400,
    );
    expect(refusal).toMatchObject({ code: 'invalid_key', param: 'id' });
  });
});
