import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SEPOLIA,
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';

const USDC_ADDRESS = '0x036CbD53842c5426634e7929541eC2318f3dCF7e';

describe('the name of a network or an asset', () => {
  let api: TestApi;
  let merchant: TestMerchant;

  beforeAll(async () => {
    api = await startApi();
    merchant = await api.openMerchant();
  });

  afterAll(async () => {
    await api.close();
  });

  const search = (path: string, names: Record<string, string>) =>
    merchant.owner.get(`${path}?${new URLSearchParams(names).toString()}`);

  const ROUTES = [
    {
      route: 'POST /v2/payments',
      status: 201,
      ask: (network: string, asset: string) =>
        api.anonymous.post('/v2/payments', { network, asset, destination: WALLET }),
    },
    {
      route: 'GET /v2/payments',
      status: 200,
      ask: (network: string, asset: string) => search('/v2/payments', { network, asset }),
    },
    {
      route: 'GET /v2/forwards',
      status: 200,
      ask: (network: string, asset: string) => search('/v2/forwards', { network, asset }),
    },
  ];

  describe.each(ROUTES)('on $route', ({ ask, status }) => {
    it.each(['base-sepolia', SEPOLIA])('can be the network %s', async (network) => {
      await bodyOf(ask(network, 'USDC'), status);
    });

    it.each(['BASE-SEPOLIA', 'Base Sepolia', 'EIP155:84532', 'dogechain'])(
      'cannot be the network %s, and the answer lists the names',
      async (network) => {
        const refusal = await refusalOf(ask(network, 'USDC'), 400);

        expect(refusal).toMatchObject({ code: 'invalid_request', param: 'network' });
        expect(refusal.message).toContain('base-sepolia');
      },
    );

    it.each([
      'USDC',
      'usdc',
      `${SEPOLIA}/erc20:${USDC_ADDRESS}`,
      `${SEPOLIA}/erc20:${USDC_ADDRESS.toLowerCase()}`,
    ])('can be the asset %s', async (asset) => {
      await bodyOf(ask('base-sepolia', asset), status);
    });

    it('cannot be an asset that nobody knows', async () => {
      const { error } = (await ask('base-sepolia', 'DOGE')).body as { error: { param: string } };

      expect(error.param).toBe('asset');
    });
  });
});
