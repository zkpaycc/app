import { WebhookEndpointEntity } from '@app/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { startWebhookReceiver } from '../../../../test/webhook-receiver.js';

const SECOND_WALLET = `0x${'22'.repeat(20)}`;

describe('checkout settings, Fast Return and reused channels', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant();
  });

  afterAll(async () => {
    await api.close();
  });

  async function patchSettings(body: Body): Promise<void> {
    await bodyOf(merchant.owner.patch('/v2/merchants/me/settings', body), 200);
  }

  async function pinEvmDestination(address: string): Promise<void> {
    const params = { networks: ['base-sepolia'], destination: address };
    await bodyOf(
      merchant.owner.post('/v2/destinations', {
        ...params,
        ...(await merchant.owner.sign('destination.set', params)),
      }),
      201,
    );
  }

  it('resolves Fast Return from merchant policy and allows per-payment overrides', async () => {
    const smallDefault = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '50000000',
      }),
      201,
    );
    expect(smallDefault['return_on']).toBe('detected');
    expect(smallDefault['auto_redirect_seconds']).toBe(5);

    const largeDefault = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '50000001',
      }),
      201,
    );
    expect(largeDefault['return_on']).toBe('confirmed');

    const nativeDefault = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'ETH',
        amount: '1000',
      }),
      201,
    );
    expect(nativeDefault['return_on']).toBe('confirmed');

    const overrideOn = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '999000000',
        return_on: 'detected',
        auto_redirect_seconds: 0,
      }),
      201,
    );
    expect(overrideOn['return_on']).toBe('detected');
    expect(overrideOn['auto_redirect_seconds']).toBe(0);

    await patchSettings({
      fast_return_mode: 'off',
      auto_redirect_seconds: 10,
      default_redirect_url: 'https://shop.example/thanks',
      default_cancel_url: 'https://shop.example/cart',
    });

    const offPayment = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '1000000',
      }),
      201,
    );
    expect(offPayment['return_on']).toBe('confirmed');
    expect(offPayment['auto_redirect_seconds']).toBe(10);
    expect(offPayment['redirect_url']).toBe('https://shop.example/thanks');
    expect(offPayment['cancel_url']).toBe('https://shop.example/cart');

    await patchSettings({ fast_return_mode: 'always' });
    const alwaysNative = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'ETH',
        amount: '1000',
      }),
      201,
    );
    expect(alwaysNative['return_on']).toBe('detected');
  });

  it('permits http://localhost and http://127.0.0.1 return links on testnets only', async () => {
    const testnetPayment = await bodyOf<Body>(
      api.anonymous.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '10000000',
        destination: WALLET,
        redirect_url: 'http://localhost:5173/thanks',
        cancel_url: 'http://127.0.0.1:5173/cart',
      }),
      201,
    );
    expect(testnetPayment['redirect_url']).toBe('http://localhost:5173/thanks');
    expect(testnetPayment['cancel_url']).toBe('http://127.0.0.1:5173/cart');
  });

  it('gives a customer the same channel again until the destination changes', async () => {
    const requestBody = {
      network: 'base-sepolia',
      asset: 'USDC',
      kind: 'per_customer',
      reference_id: 'cust_reuse_1',
      reuse_channel: true,
    };

    const [first, second] = await Promise.all([
      merchant.owner.post('/v2/payments', requestBody),
      merchant.owner.post('/v2/payments', requestBody),
    ]);
    const statuses = [first.status, second.status].sort();
    expect(statuses).toEqual([200, 201]);
    expect((first.body as Body)['id']).toBe((second.body as Body)['id']);

    await pinEvmDestination(SECOND_WALLET);
    const rotated = await bodyOf<Body>(
      merchant.owner.post('/v2/payments', requestBody),
      201,
    );
    expect(rotated['id']).not.toBe((first.body as Body)['id']);
    expect(String(rotated['destination']).toLowerCase()).toContain(SECOND_WALLET.toLowerCase());
  });

  it('gives a customer a new channel once we use another contract', async () => {
    const requestBody = {
      network: 'base-sepolia',
      asset: 'USDC',
      kind: 'per_customer',
      reference_id: 'cust_reuse_contract',
      reuse_channel: true,
    };
    const old = await bodyOf<Body>(merchant.owner.post('/v2/payments', requestBody), 201);
    await api.dataSource.query('UPDATE payments SET anchor = $2 WHERE digest = $1', [
      Buffer.from(String(old['digest']), 'hex'),
      Buffer.alloc(20, 0x42),
    ]);

    const renewed = await bodyOf<Body>(merchant.owner.post('/v2/payments', requestBody), 201);

    expect(renewed['id']).not.toBe(old['id']);
  });

  it('stores webhook_url on a new reused channel and warns only when reused with a different webhook_url', async () => {
    const receiver = await startWebhookReceiver();
    const other = await startWebhookReceiver();
    try {
      const requestBody = {
        network: 'base-sepolia',
        asset: 'USDC',
        kind: 'per_customer',
        reference_id: 'cust_reuse_hook',
        reuse_channel: true,
        webhook_url: receiver.url,
      };
      const created = await bodyOf<Body>(merchant.owner.post('/v2/payments', requestBody), 201);
      const endpoints = await api.dataSource
        .getRepository(WebhookEndpointEntity)
        .findBy({ paymentDigest: Buffer.from(String(created['digest']), 'hex') });
      expect(endpoints).toMatchObject([{ url: receiver.url, merchantId: null, status: 'active' }]);

      const sameHook = await bodyOf<Body>(merchant.owner.post('/v2/payments', requestBody), 200);
      expect(sameHook['id']).toBe(created['id']);
      expect(sameHook['warnings']).toEqual([]);

      const diffHook = await bodyOf<Body>(
        merchant.owner.post('/v2/payments', { ...requestBody, webhook_url: other.url }),
        200,
      );
      expect(diffHook['id']).toBe(created['id']);
      expect(diffHook['warnings']).toMatchObject([
        { code: 'fields_ignored', message: expect.stringContaining('webhook_url') as string },
      ]);

      const withoutHookBody = {
        network: 'base-sepolia',
        asset: 'USDC',
        kind: 'per_customer',
        reference_id: 'cust_reuse_no_hook',
        reuse_channel: true,
      };
      const createdWithoutHook = await bodyOf<Body>(
        merchant.owner.post('/v2/payments', withoutHookBody),
        201,
      );
      const addedHook = await bodyOf<Body>(
        merchant.owner.post('/v2/payments', { ...withoutHookBody, webhook_url: other.url }),
        200,
      );
      expect(addedHook['id']).toBe(createdWithoutHook['id']);
      expect(addedHook['warnings']).toMatchObject([
        { code: 'fields_ignored', message: expect.stringContaining('webhook_url') as string },
      ]);
    } finally {
      await receiver.close();
      await other.close();
    }
  });

  it('rejects invalid reuse_channel combinations', async () => {
    expect(
      await refusalOf(
        api.anonymous.post('/v2/payments', {
          network: 'base-sepolia',
          asset: 'USDC',
          kind: 'per_customer',
          reference_id: 'cust_1',
          destination: WALLET,
          reuse_channel: true,
        }),
        422,
      ),
    ).toMatchObject({ param: 'reuse_channel' });

    expect(
      await refusalOf(
        merchant.owner.post('/v2/payments', {
          network: 'base-sepolia',
          asset: 'USDC',
          kind: 'per_customer',
          reuse_channel: true,
        }),
        422,
      ),
    ).toMatchObject({ param: 'reference_id' });

    expect(
      await refusalOf(
        merchant.owner.post('/v2/payments', {
          network: 'base-sepolia',
          asset: 'USDC',
          amount: '10000000',
          kind: 'single',
          reference_id: 'ord_1',
          reuse_channel: true,
        }),
        422,
      ),
    ).toMatchObject({ param: 'reuse_channel' });
  });
});
