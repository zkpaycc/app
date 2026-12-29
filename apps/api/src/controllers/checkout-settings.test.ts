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

const SECOND_WALLET = `0x${'22'.repeat(20)}`;

describe('checkout settings, Fast Return, and atomic channel reuse', () => {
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
    await bodyOf(merchant.owner.patch('/v2/merchant/settings', body), 200);
  }

  async function pinEvmDestination(address: string): Promise<void> {
    const params = { family: 'eip155', destination: address };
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

  it('atomically reuses channels for the same reference_id and rotates on destination change', async () => {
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
