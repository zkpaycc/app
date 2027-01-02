import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFUSING_WALLET,
  UNREADABLE_WALLET,
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
  type TestSession,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';

const SECOND_WALLET = `0x${'22'.repeat(20)}`;

interface Profile {
  readonly id: string;
  readonly display_name: string;
}

describe('a merchant account', () => {
  let api: TestApi;

  beforeAll(async () => {
    api = await startApi();
  });

  afterAll(async () => {
    await api.close();
  });

  const countMerchants = async (): Promise<number> => {
    const [row] = await api.dataSource.query<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM merchants',
    );
    return row?.count ?? 0;
  };

  const readProfile = (session: TestSession) =>
    bodyOf<Profile>(session.get('/v2/merchants/me'), 200);

  describe('is created', () => {
    it('for the wallet that is signed in, which becomes its owner', async () => {
      const session = await api.signIn();

      const created = await bodyOf<Profile>(
        session.post('/v2/merchants', { display_name: '  Acme Ltd ' }),
        201,
      );

      const { address } = session.account;
      expect(created).toMatchObject({
        display_name: 'Acme Ltd',
        role: 'owner',
        account: `eip155:8453:${address}`,
        owner_wallet: `eip155:${address}`,
      });
      expect(await readProfile(session)).toEqual(created);
    });

    it('once for each wallet, also when it is sent twice at the same time', async () => {
      const session = await api.signIn();
      const before = await countMerchants();

      const answers = await Promise.all([
        session.post('/v2/merchants', { display_name: 'One' }),
        session.post('/v2/merchants', { display_name: 'Two' }),
      ]);

      expect(answers.map(({ status }) => status).sort()).toEqual([201, 409]);
      expect(await countMerchants()).toBe(before + 1);
    });

    it.each([
      ['no name', {}, 'display_name'],
      ['an empty name', { display_name: ' ' }, 'display_name'],
      ['a name that is too long', { display_name: 'x'.repeat(121) }, 'display_name'],
      ['a name of two lines', { display_name: 'Acme\nLtd' }, 'display_name'],
      ['a name that turns the text around', { display_name: 'Acme \u202Etxt' }, 'display_name'],
      ['a field it does not know', { display_name: 'Acme', email: 'a@b.c' }, 'email'],
    ])('not with %s', async (_case, body, param) => {
      const session = await api.signIn();

      expect(await refusalOf(session.post('/v2/merchants', body), 400)).toMatchObject({
        code: 'invalid_request',
        param,
      });
    });
  });

  describe('is changed', () => {
    let merchant: TestMerchant;

    beforeEach(async () => {
      merchant = await api.openMerchant();
    });

    const readSettings = ({ owner } = merchant) =>
      bodyOf<Body>(owner.get('/v2/merchants/me/settings'), 200);

    it('by giving it another name, which the next text to sign shows', async () => {
      const renamed = await bodyOf<Profile>(
        merchant.owner.patch('/v2/merchants/me', { display_name: 'Beta Ltd' }),
        200,
      );

      expect(renamed).toMatchObject({ id: merchant.id, display_name: 'Beta Ltd' });
      expect(await readProfile(merchant.owner)).toEqual(renamed);
      const { text } = await bodyOf<{ text: string }>(
        merchant.owner.post('/v2/auth/actions', {
          action: 'api_key.create',
          params: { name: 'Key', scopes: ['payments:read'], livemode: false },
        }),
        200,
      );
      expect(text).toContain(`Merchant: Beta Ltd (${merchant.id})`);
    });

    const DEFAULT_SETTINGS = {
      tolerance_bps: 0,
      fast_return_mode: 'stablecoins_up_to',
      fast_return_max_usd_cents: 5000,
      auto_redirect_seconds: 5,
      default_redirect_url: null,
      default_cancel_url: null,
    };

    it('by setting how much a payment may fall short, which starts at nothing', async () => {
      expect(await readSettings()).toEqual(DEFAULT_SETTINGS);

      const answer = await bodyOf<Body>(
        merchant.owner.patch('/v2/merchants/me/settings', { tolerance_bps: 150 }),
        200,
      );

      expect(answer).toEqual({ ...DEFAULT_SETTINGS, tolerance_bps: 150 });
      expect(await readSettings()).toEqual({ ...DEFAULT_SETTINGS, tolerance_bps: 150 });
    });

    it('by updating checkout speed and default return links', async () => {
      const updated = await bodyOf<Body>(
        merchant.owner.patch('/v2/merchants/me/settings', {
          fast_return_mode: 'always',
          fast_return_max_usd_cents: 25000,
          auto_redirect_seconds: 10,
          default_redirect_url: 'https://shop.example/thanks',
          default_cancel_url: 'https://shop.example/cart',
        }),
        200,
      );
      expect(updated).toEqual({
        tolerance_bps: 0,
        fast_return_mode: 'always',
        fast_return_max_usd_cents: 25000,
        auto_redirect_seconds: 10,
        default_redirect_url: 'https://shop.example/thanks',
        default_cancel_url: 'https://shop.example/cart',
      });
      const cleared = await bodyOf<Body>(
        merchant.owner.patch('/v2/merchants/me/settings', {
          default_redirect_url: null,
          default_cancel_url: null,
        }),
        200,
      );
      expect(cleared).toMatchObject({
        default_redirect_url: null,
        default_cancel_url: null,
      });
    });

    it.each([
      ['a negative number', { tolerance_bps: -1 }, 'tolerance_bps'],
      ['more than 10%', { tolerance_bps: 1_001 }, 'tolerance_bps'],
      ['a fraction', { tolerance_bps: 1.5 }, 'tolerance_bps'],
      ['text', { tolerance_bps: '0x10' }, 'tolerance_bps'],
      ['true', { tolerance_bps: true }, 'tolerance_bps'],
      ['nothing', {}, undefined],
      ['a field it does not know', { tolerance_bps: 1, fiat_currency: 'USD' }, 'fiat_currency'],
      ['a localhost default redirect url', { default_redirect_url: 'http://localhost:3000/thanks' }, 'default_redirect_url'],
      ['a bad fast_return_mode', { fast_return_mode: 'instant' }, 'fast_return_mode'],
    ])('not to %s', async (_case, body, param) => {
      const refusal = await refusalOf(merchant.owner.patch('/v2/merchants/me/settings', body), 400);
      expect(refusal).toMatchObject({
        code: 'invalid_request',
        ...(param === undefined ? {} : { param }),
      });
      expect(await readSettings()).toEqual(DEFAULT_SETTINGS);
    });

    it('in two ways at the same time, and both last', async () => {
      await sendDuring(
        api.dataSource,
        (manager) => manager.query('SELECT 1 FROM merchants WHERE id = $1 FOR UPDATE', [merchant.id]),
        [
          () => merchant.owner.patch('/v2/merchants/me', { display_name: 'Beta Ltd' }),
          () => merchant.owner.patch('/v2/merchants/me/settings', { tolerance_bps: 150 }),
        ],
      );

      expect(await readProfile(merchant.owner)).toMatchObject({ display_name: 'Beta Ltd' });
      expect(await readSettings()).toEqual({ ...DEFAULT_SETTINGS, tolerance_bps: 150 });
    });

    it('without changing any other account', async () => {
      const other = await api.openMerchant();

      await merchant.owner.patch('/v2/merchants/me', { display_name: 'Beta Ltd' });
      await merchant.owner.patch('/v2/merchants/me/settings', { tolerance_bps: 150 });

      expect(await readProfile(other.owner)).toMatchObject({ display_name: 'Acme Ltd' });
      expect(await readSettings(other)).toEqual(DEFAULT_SETTINGS);
    });
  });

  describe('is set up with one signature', () => {
    let owner: TestSession;

    beforeEach(async () => {
      owner = await api.signIn();
      await bodyOf(owner.post('/v2/merchants', { display_name: 'Acme Ltd' }), 201);
    });

    const walletsOf = (...addresses: readonly string[]) =>
      addresses.map((destination) => ({ network: 'base-sepolia', destination }));

    const askToSetUp = (params: Body) =>
      owner.post('/v2/auth/actions', { action: 'onboarding.setup', params });

    const setUp = async (params: Body) =>
      owner.post('/v2/merchants/me/onboarding', {
        ...params,
        ...(await owner.sign('onboarding.setup', params)),
      });

    const countPinned = async (): Promise<number> => {
      const { data } = await bodyOf<{ data: unknown[] }>(owner.get('/v2/destinations'), 200);
      return data.length;
    };

    it('that pins its wallet per network and creates a key for each mode', async () => {
      const answer = await setUp({
        destinations: [
          { network: 'base', destination: WALLET },
          { network: 'solana-devnet', destination: 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m' },
        ],
        create_starter_keys: true,
      });

      expect(answer.status).toBe(201);
      expect(answer.body).toMatchObject({
        destinations: [
          {
            family: 'eip155',
            network: 'eip155:8453',
            livemode: true,
            destination: `eip155:8453:${WALLET}`,
            status: 'active',
          },
          {
            family: 'solana',
            network: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
            livemode: false,
            destination: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m',
            status: 'active',
          },
        ],
        api_keys: [
          { name: 'Starter test key', livemode: false },
          { name: 'Starter live key', livemode: true },
        ],
      });
      const { data: changes } = await bodyOf<{ data: Body[] }>(
        owner.get('/v2/destinations/changes'),
        200,
      );
      expect(changes.map(({ action, network, livemode, new: added }) => [action, network, livemode, added]).sort()).toEqual([
        ['add', 'eip155:8453', true, `eip155:8453:${WALLET}`],
        ['add', 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', false, 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1:GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m'],
      ]);
    });

    it('once, also when it is sent twice at the same time', async () => {
      const params = { destinations: walletsOf(WALLET), create_starter_keys: true };

      const answers = await Promise.all([setUp(params), setUp(params)]);

      expect(answers.map(({ status }) => status).toSorted()).toEqual([201, 409]);
      expect(await countPinned()).toBe(1);
      const { data: keys } = await bodyOf<{ data: unknown[] }>(owner.get('/v2/api-keys'), 200);
      expect(keys).toHaveLength(2);
    });

    it('that creates no key unless it is asked to', async () => {
      const answer = await setUp({ destinations: walletsOf(WALLET) });

      expect(answer.body).toMatchObject({ api_keys: [] });
    });

    it('that pins every wallet or none', async () => {
      const params = {
        destinations: [
          { network: 'solana-devnet', destination: 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m' },
          { network: 'base-sepolia', destination: WALLET },
        ],
      };
      const signed = await owner.sign('onboarding.setup', params);
      await setUp({ destinations: walletsOf(WALLET) });

      const refusal = await refusalOf(
        owner.post('/v2/merchants/me/onboarding', { ...params, ...signed }),
        409,
      );

      expect(refusal).toMatchObject({
        code: 'destination_already_active',
        param: 'destinations[1].destination',
      });
      expect(await countPinned()).toBe(1);
    });

    it.each([
      ['no wallet', [], 400, 'params.destinations'],
      [
        'two wallets for the same network',
        walletsOf(WALLET, SECOND_WALLET),
        400,
        'params.destinations[1].network',
      ],
      [
        'a wallet that cannot take the native coin',
        walletsOf(REFUSING_WALLET),
        422,
        'params.destinations[0].destination',
      ],
      [
        'something that is not an address',
        walletsOf('0x1234'),
        422,
        'params.destinations[0].destination',
      ],
      [
        'a network it does not know',
        [{ network: 'doge-mainnet', destination: WALLET }],
        422,
        'params.destinations[0].network',
      ],
    ])('but not with %s', async (_case, destinations, status, param) => {
      expect(await refusalOf(askToSetUp({ destinations }), status)).toMatchObject({ param });
    });

    it('but not while a chain cannot be read', async () => {
      const refusal = await refusalOf(
        askToSetUp({ destinations: walletsOf(UNREADABLE_WALLET) }),
        503,
      );

      expect(refusal.code).toBe('service_unavailable');
    });

    it('and reads no chain for more wallets than it takes', async () => {
      const getReader = vi.spyOn(api.runtime, 'getReader');

      const refusal = await refusalOf(
        askToSetUp({ destinations: walletsOf(...Array.from({ length: 21 }, () => WALLET)) }),
        400,
      );

      expect(refusal.param).toBe('params.destinations');
      expect(getReader).not.toHaveBeenCalled();
      getReader.mockRestore();
    });
  });
});
