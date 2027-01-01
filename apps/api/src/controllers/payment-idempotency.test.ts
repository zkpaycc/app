import { DestinationEntity, MerchantActionEntity, PaymentEntity } from '@app/db';
import type { Response } from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';
import { arrivalAt, recordTransfers } from '../../../../test/payments.js';
import { startWebhookReceiver } from '../../../../test/webhook-receiver.js';

const PRICE = { network: 'base-sepolia', asset: 'USDC', amount: '25000000' };
const TERMS = { ...PRICE, destination: WALLET };
const KEY = 'ORD-4411';

interface Created {
  readonly id: string;
  readonly digest: string;
}

describe('an Idempotency-Key on POST /v2/payments', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
    await api.redis.flushdb();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await api.close();
  });

  const send = (caller: Caller, body?: Body, key = KEY) => {
    const isAccount =
      caller === merchant.testKey || caller === merchant.liveKey || caller === merchant.owner;
    return caller.post('/v2/payments', body ?? (isAccount ? PRICE : TERMS)).set('Idempotency-Key', key);
  };

  const create = (caller: Caller, body?: Body, key?: string): Promise<Created> =>
    bodyOf<Created>(send(caller, body, key), 201);

  const from = (headers: Readonly<Record<string, string>>): Caller => api.withHeaders(headers);

  const payments = () => api.dataSource.getRepository(PaymentEntity);

  const signForSolana = async (): Promise<DestinationEntity> => {
    const action = await api.dataSource.getRepository(MerchantActionEntity).save({
      merchantId: merchant.id,
      account: `eip155:1:0x${'11'.repeat(20)}`,
      action: 'destination.set',
      params: {},
      origin: 'https://dashboard.example.com',
      signedText: 'test',
      signature: '0x',
    });
    return api.dataSource.getRepository(DestinationEntity).save({
      merchantId: merchant.id,
      network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
      livemode: false,
      destination: Buffer.alloc(32, 7),
      caip10: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx',
      status: 'active',
      activatedActionId: action.id,
    });
  };

  it.each<[string, () => Caller]>([
    ['no token', () => api.anonymous],
    ['a key', () => merchant.testKey],
    ['a sign-in', () => merchant.owner],
  ])('gives the same payment again: %s', async (_name, caller) => {
    const first = await create(caller());

    const again = await send(caller());

    expect(again.status).toBe(200);
    expect(again.headers['idempotent-replayed']).toBe('true');
    expect((again.body as Created).id).toBe(first.id);
  });

  it('shows the payment as it is by now', async () => {
    const { digest } = await create(merchant.testKey);
    const payment = await payments().findOneByOrFail({ digest: Buffer.from(digest, 'hex') });
    await recordTransfers(api.dataSource, payment, arrivalAt(payment, { amount: '25000000' }));

    expect(await bodyOf(send(merchant.testKey), 200)).toMatchObject({ digest, status: 'paid' });
  });

  it('does not say that a webhook_url had no effect when it is the one in use', async () => {
    const receiver = await startWebhookReceiver();
    try {
      const withHook = { ...TERMS, webhook_url: receiver.url };
      await create(api.anonymous, withHook);

      expect(await bodyOf(send(api.anonymous, withHook), 200)).toMatchObject({ warnings: [] });
    } finally {
      await receiver.close();
    }
  });

  it('is used up by a payment that existed before, too', async () => {
    const { id } = await create(api.anonymous, TERMS, 'another-key');
    await bodyOf(send(api.anonymous, { id }), 200);

    expect((await send(api.anonymous, { id })).headers['idempotent-replayed']).toBe('true');
    await refusalOf(send(api.anonymous, TERMS), 409);
  });

  it('says nothing about a replay when the payment is new', async () => {
    const { headers } = await send(api.anonymous);

    expect(headers).not.toHaveProperty('idempotent-replayed');
  });

  it('does not depend on the order of the fields', async () => {
    const { id } = await create(api.anonymous, { asset: 'USDC', network: 'base', destination: WALLET });

    const again = { destination: WALLET, network: 'base', asset: 'USDC' };

    expect(await bodyOf(send(api.anonymous, again), 200)).toMatchObject({ id });
  });

  it('is refused with another request', async () => {
    await create(merchant.testKey);

    const refusal = await refusalOf(send(merchant.testKey, { ...PRICE, amount: '1' }), 409);

    expect(refusal.code).toBe('idempotency_conflict');
  });

  it('makes one payment out of requests that come at once', async () => {
    const answers = await sendDuring(
      api.dataSource,
      (manager) => manager.query('LOCK TABLE payments'),
      Array.from({ length: 5 }, () => () => send(merchant.testKey)),
    );

    expect(answers.map(({ status }: Response) => status).sort()).toEqual([200, 200, 200, 200, 201]);
    expect(new Set(answers.map(({ body }) => (body as Created).id)).size).toBe(1);
    expect(await payments().countBy({ merchantId: merchant.id })).toBe(1);
  });

  it('counts for one merchant in one mode, and apart for the dashboard', async () => {
    const other = await api.openMerchant();
    const onMainnet = { ...PRICE, network: 'base' };

    const ids = [
      await create(merchant.testKey),
      await create(merchant.liveKey, onMainnet),
      await create(merchant.owner),
      await create(other.testKey, PRICE),
      await create(api.anonymous),
    ].map(({ id }) => id);

    expect(new Set(ids).size).toBe(ids.length);
  });

  it('stays free after a refusal, so the same request works once its reason is gone', async () => {
    const onSolana = { network: 'solana-devnet', asset: 'USDC' };
    await refusalOf(send(merchant.testKey, onSolana), 422);
    await signForSolana();

    await create(merchant.testKey, onSolana);
  });

  it('stays free after the limit of creates', async () => {
    const counter = `rl:pay:create:m:${merchant.id}`;
    await api.redis.set(counter, 600, 'EX', 30);
    const limited = await send(merchant.testKey);
    await api.redis.del(counter);

    expect(limited.status).toBe(429);
    expect(Number(limited.headers['retry-after'])).toBeLessThanOrEqual(30);
    await create(merchant.testKey);
  });

  it('finds the payment again when the first request broke off after it was stored', async () => {
    const { id } = await create(merchant.testKey);
    vi.spyOn(api.dataSource.manager, 'query').mockRejectedValueOnce(new Error('connection lost'));
    await refusalOf(send(merchant.testKey), 500);

    expect(await bodyOf(send(merchant.testKey), 200)).toMatchObject({ id });
  });

  it('stores the payment later when the first request broke off before that', async () => {
    vi.spyOn(api.dataSource, 'transaction').mockRejectedValueOnce(new Error('connection lost'));
    await refusalOf(send(merchant.testKey), 500);

    await create(merchant.testKey);

    expect(await payments().countBy({ merchantId: merchant.id })).toBe(1);
  });

  describe('with reuse_channel', () => {
    const CHANNEL = {
      network: 'base-sepolia',
      asset: 'USDC',
      kind: 'per_customer',
      reference_id: 'cust_1',
      reuse_channel: true,
    };

    it('gives a new channel once we use another contract', async () => {
      const old = await create(merchant.testKey, CHANNEL);
      await payments().update(
        { digest: Buffer.from(old.digest, 'hex') },
        { anchor: Buffer.alloc(20, 0x42) },
      );

      const renewed = await create(merchant.testKey, CHANNEL);

      expect(renewed.id).not.toBe(old.id);
      expect(await bodyOf(send(merchant.testKey, CHANNEL), 200)).toMatchObject({ id: renewed.id });
    });

    it.each([
      ['amount', [{}, { amount: '1000000' }, { amount: '2000000' }]],
      [
        'price expiry',
        [
          {},
          { quote_expiry: '2036-01-31T12:00:00Z' },
          { quote_expiry: '2036-01-31T12:00:01Z' },
        ],
      ],
      ['asset', [{}, { asset: 'ETH' }]],
    ])('keeps a channel for each %s', async (_label, terms) => {
      const requests = terms.map((term, i) => ({ body: { ...CHANNEL, ...term }, key: `key-${String(i)}` }));
      const ids: string[] = [];
      for (const { body, key } of requests) {
        ids.push((await create(merchant.testKey, body, key)).id);
      }

      expect(new Set(ids).size).toBe(terms.length);
      for (const [i, { body, key }] of requests.entries()) {
        const again = await bodyOf(send(merchant.testKey, body, `${key}-again`), 200);
        expect(again).toMatchObject({ id: ids[i] });
      }
    });

    it('never hands out a payment that is paid only once', async () => {
      const single = { ...PRICE, kind: 'single', reference_id: CHANNEL.reference_id };
      const paidOnce = await create(merchant.testKey, single, 'another-key');

      const channel = await create(merchant.testKey, { ...CHANNEL, amount: PRICE.amount });

      expect(channel).toMatchObject({ kind: 'per_customer' });
      expect(channel.id).not.toBe(paidOnce.id);
    });

    it('gives the newest of several channels', async () => {
      const separate = { ...CHANNEL, reuse_channel: false };
      await create(merchant.testKey, separate, 'first');
      const newest = await create(merchant.testKey, separate, 'second');

      expect(await bodyOf(send(merchant.testKey, CHANNEL), 200)).toMatchObject({ id: newest.id });
    });

    it('warns about the wallet of a new channel', async () => {
      await signForSolana();
      const onSolana = { ...CHANNEL, network: 'solana-devnet', asset: 'SOL' };

      expect(await create(merchant.testKey, onSolana)).toMatchObject({
        warnings: [{ code: 'solana_unfunded_destination' }],
      });
    });

    it('warns about a small amount each time', async () => {
      const small = { ...CHANNEL, amount: '1' };
      await create(merchant.testKey, small, 'another-key');

      expect(await bodyOf(send(merchant.testKey, small), 200)).toMatchObject({
        warnings: [{ code: 'below_sweep_threshold' }],
      });
    });

    it('opens the channel later when the first one was never stored', async () => {
      const lost = await create(merchant.testKey, CHANNEL);
      await payments().delete({ digest: Buffer.from(lost.digest, 'hex') });

      await create(merchant.testKey, CHANNEL);

      expect(await payments().countBy({ merchantId: merchant.id })).toBe(1);
    });

    it('is refused for another customer, who may have a channel already', async () => {
      const [withChannel, withoutChannel] = ['cust_2', 'cust_3'].map((id) => ({
        ...CHANNEL,
        reference_id: id,
      }));
      await create(merchant.testKey, withChannel, 'another-key');
      await create(merchant.testKey, CHANNEL);

      for (const request of [withChannel, withoutChannel]) {
        const refusal = await refusalOf(send(merchant.testKey, request), 409);
        expect(refusal.code).toBe('idempotency_conflict');
      }
    });

    it('is used up by a channel that existed before, too', async () => {
      await create(merchant.testKey, CHANNEL, 'another-key');
      await bodyOf(send(merchant.testKey, CHANNEL), 200);

      await refusalOf(send(merchant.testKey), 409);
    });
  });

  it('is kept for a day', async () => {
    await create(merchant.testKey);

    const [name = ''] = await api.redis.keys('zkpay:idem:*');

    expect(await api.redis.ttl(name)).toBeGreaterThan(86_390);
    expect(await api.redis.ttl(name)).toBeLessThanOrEqual(86_400);
  });

  it.each([
    ['nothing in it', ''],
    ['more than 255 characters', 'x'.repeat(256)],
    ['a tab', 'a\tb'],
  ])('is refused with %s', async (_name, key) => {
    expect(await refusalOf(send(api.anonymous, TERMS, key), 400)).toMatchObject({
      code: 'invalid_request',
      param: 'Idempotency-Key',
    });
  });

  it('is never ignored when Valkey is down, though a create without one works', async () => {
    vi.spyOn(api.redis, 'get').mockRejectedValue(new Error('connection lost'));
    vi.spyOn(api.redis, 'set').mockRejectedValue(new Error('connection lost'));

    expect((await refusalOf(send(api.anonymous), 503)).code).toBe('service_unavailable');
    await bodyOf(api.anonymous.post('/v2/payments', TERMS), 201);
  });

  it('leaves no secret behind on the routes that answer with one', async () => {
    const key = { name: 'Shop', scopes: ['payments:read'], test_mode: true };
    const signature = await merchant.owner.sign('api_key.create', key);

    const created = await bodyOf<{ key: string }>(
      merchant.owner
        .post('/v2/api-keys', { ...key, ...signature })
        .set('Idempotency-Key', 'a-key-for-the-shop'),
      201,
    );

    const names = await api.redis.keys('*');
    const texts = await Promise.all(names.map((name) => api.redis.get(name).catch(() => '')));
    expect(texts.join('\n')).not.toContain(created.key);
  });

  describe('from visitors without a token', () => {
    const isSameVisitor = async (first: Caller, second: Caller): Promise<boolean> => {
      const { id } = await create(first);
      const answer = await send(second);
      return (answer.body as Created).id === id;
    };

    it('belongs to the address that Cloudflare names, whatever else the request says', async () => {
      const visitor = from({ 'CF-Connecting-IP': '198.51.100.7' });

      const withForgedHeader = from({
        'CF-Connecting-IP': '198.51.100.7',
        'X-Forwarded-For': '203.0.113.9',
      });

      expect(await isSameVisitor(visitor, withForgedHeader)).toBe(true);
      expect((await send(from({ 'CF-Connecting-IP': '198.51.100.8' }))).status).toBe(201);
    });

    it('belongs to a whole IPv6 network, because one visitor has all of it', async () => {
      const visitor = from({ 'CF-Connecting-IP': '2001:db8:1:2::1' });

      const elsewhereInIt = from({ 'CF-Connecting-IP': '2001:db8:1:2:ffff::9' });

      expect(await isSameVisitor(visitor, elsewhereInIt)).toBe(true);
      expect((await send(from({ 'CF-Connecting-IP': '2001:db8:1:3::1' }))).status).toBe(201);
    });

    it('belongs to the address of the connection when the header is not an address', async () => {
      const visitor = from({ 'CF-Connecting-IP': 'not-an-ip' });

      expect(await isSameVisitor(visitor, api.anonymous)).toBe(true);
    });
  });
});
