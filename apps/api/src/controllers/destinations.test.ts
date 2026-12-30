import { EventEntity, MerchantActionEntity } from '@app/db';
import { mintId } from '@zkpay/sdk/mint';
import type { Response } from 'supertest';
import { recoverMessageAddress, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFUSING_WALLET,
  SEPOLIA,
  SOLANA_DEVNET,
  UNREADABLE_WALLET,
  WALLET,
  bodyOf,
  refusalOf,
  startApi,
  type Body,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import { sendDuring } from '../../../../test/concurrent-writers.js';

const BASE = 'eip155:8453';
const ETHEREUM = 'eip155:1';
const BSC = 'eip155:56';
const NEW_WALLET = `0x${'22'.repeat(20)}`;
const UNKNOWN_WALLET = `0x${'33'.repeat(20)}`;
const SOLANA_WALLET = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
const OTHER_SOLANA_WALLET = 'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx';
const USDC_ON_SEPOLIA = 'eip155:84532/erc20:0x036cbd53842c5426634e7929541ec2318f3dcf7e';

interface ListedDestination {
  readonly id: string;
  readonly family: string;
  readonly network: string;
  readonly livemode: boolean;
  readonly destination: string;
  readonly status: string;
  readonly owner_signature: string;
  readonly signed_text: string;
  readonly signed_by: string;
}

describe('destinations', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let sepoliaWalletId: string;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant([WALLET]);
    sepoliaWalletId = merchant.destinationIdsByNetwork[SEPOLIA] ?? '';
  });

  afterAll(async () => {
    await api.close();
  });

  const pin = async (change: Body, { owner } = merchant) => {
    const params = { networks: [SEPOLIA], ...change };
    const signed = await owner.sign('destination.set', params);
    return owner.post('/v2/destinations', { ...params, ...signed });
  };

  const pinAtOnce = async (changes: readonly Body[]): Promise<number[]> => {
    const signed = await Promise.all(
      changes.map(async (change) => {
        const params = { networks: [SEPOLIA], ...change };
        return { ...params, ...(await merchant.owner.sign('destination.set', params)) };
      }),
    );
    const answers = await sendDuring(
      api.dataSource,
      (manager) => manager.query('LOCK TABLE destinations IN SHARE MODE'),
      signed.map((body) => () => merchant.owner.post('/v2/destinations', body)),
    );
    return answers.map(({ status }) => status).sort();
  };

  const askToSign = ({ action, ...params }: Body, { owner } = merchant) =>
    owner.post('/v2/auth/actions', { action, params });

  const retire = async (id: string, { owner } = merchant) =>
    owner.post(
      `/v2/destinations/${id}/retire`,
      await owner.sign('destination.retire', { destination_id: id }),
    );

  const list = async (query = '', { owner } = merchant): Promise<ListedDestination[]> => {
    const { data } = await bodyOf<{ data: ListedDestination[] }>(
      owner.get(`/v2/destinations${query === '' ? '' : `?${query}`}`),
      200,
    );
    return data;
  };

  const listActiveOn = async (network = SEPOLIA, team = merchant): Promise<string[]> =>
    (await list(`status=active&network=${network}`, team)).map(({ destination }) =>
      destination.slice(destination.lastIndexOf(':') + 1).toLowerCase(),
    );

  const readHistory = async (query = '') => {
    const { data } = await bodyOf<{ data: unknown[] }>(
      merchant.owner.get(`/v2/destinations/changes${query === '' ? '' : `?${query}`}`),
      200,
    );
    const events = await api.dataSource
      .getRepository(EventEntity)
      .countBy({ merchantId: merchant.id, type: 'destination.changed' });
    const signatures = await api.dataSource
      .getRepository(MerchantActionEntity)
      .countBy({ merchantId: merchant.id });
    return { changes: data, events, signatures };
  };

  const createPayment = (terms: Body = {}, key = merchant.testKey) =>
    bodyOf<{ id: string; ref: string }>(
      key.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        ...terms,
      }),
      201,
    );

  const readRetiredAt = async (id: string): Promise<string | null> => {
    const payment = await bodyOf<{ destination_retired_at: string | null }>(
      api.anonymous.get(`/v2/payments/${id}`),
      200,
    );
    return payment.destination_retired_at;
  };

  it('are the only wallets that a key can register an id for on that network', async () => {
    const { id } = await mintId(
      { network: SEPOLIA, asset: USDC_ON_SEPOLIA },
      { destination: UNKNOWN_WALLET, snapshot: api.runtime.registry.client.getSnapshot() },
    );

    expect(await refusalOf(merchant.testKey.post('/v2/payments', { id }), 422)).toMatchObject({
      code: 'destination_not_pinned',
      param: 'id',
    });
  });

  it('are listed with what the owner signed, so that anyone can check it', async () => {
    const { data: pinned } = await bodyOf<{ data: { id: string }[] }>(
      pin({ destination: NEW_WALLET }),
      201,
    );
    const id = pinned[0]?.id ?? '';

    const [newest] = await list(`network=${SEPOLIA}`);

    const { address } = merchant.owner.account;
    expect(newest).toMatchObject({
      id,
      family: 'eip155',
      network: SEPOLIA,
      livemode: false,
      destination: `${SEPOLIA}:${NEW_WALLET}`,
      status: 'active',
      signed_by: `eip155:8453:${address.toLowerCase()}`,
    });
    expect(newest?.signed_text).toContain('Mode: test');
    expect(newest?.signed_text).toContain(`Network: Base Sepolia (${SEPOLIA})`);
    expect(newest?.signed_text).toContain(`New destination: ${NEW_WALLET}`);
    expect(newest?.signed_text).toContain(`Replaces: ${WALLET}`);
    const signer = await recoverMessageAddress({
      message: newest?.signed_text ?? '',
      signature: newest?.owner_signature as Hex,
    });
    expect(signer).toBe(address);
  });

  it('filters by livemode and network', async () => {
    const liveOnly = await list('livemode=true');
    const testOnly = await list('livemode=false');
    const baseOnly = await list('network=base');

    expect(liveOnly.every((row) => row.livemode)).toBe(true);
    expect(liveOnly.map((row) => row.network).sort()).toEqual([ETHEREUM, BSC, BASE].sort());
    expect(testOnly.map((row) => row.network)).toEqual([SEPOLIA]);
    expect(baseOnly.map((row) => row.network)).toEqual([BASE]);
  });

  it('are shown only to their own merchant', async () => {
    const other = await api.openMerchant([{ network: BASE, destination: NEW_WALLET }]);

    expect(await listActiveOn(SEPOLIA)).toEqual([WALLET]);
    expect(await listActiveOn(BASE, other)).toEqual([NEW_WALLET]);
    const { data } = await bodyOf<{ data: Body[] }>(
      other.owner.get('/v2/destinations/changes'),
      200,
    );
    expect(data.map(({ new: added }) => added)).toEqual([`${BASE}:${NEW_WALLET}`]);
  });

  it('are not listed by a status that does not exist', async () => {
    const refusal = await refusalOf(merchant.owner.get('/v2/destinations?status=pending'), 400);

    expect(refusal).toMatchObject({ code: 'invalid_request', param: 'status' });
  });

  it.each<[change: string, make: () => PromiseLike<Response>, expected: () => Body, livemode: boolean]>([
    [
      'added for a new network',
      () => pin({ networks: [SOLANA_DEVNET], destination: SOLANA_WALLET }),
      () => ({
        action: 'add',
        family: 'solana',
        network: SOLANA_DEVNET,
        livemode: false,
        old: null,
        new: `${SOLANA_DEVNET}:${SOLANA_WALLET}`,
      }),
      false,
    ],
    [
      'replaced on one network',
      () => pin({ networks: [BASE], destination: NEW_WALLET }),
      () => ({
        action: 'change',
        family: 'eip155',
        network: BASE,
        livemode: true,
        old: `${BASE}:${WALLET}`,
        new: `${BASE}:${NEW_WALLET}`,
      }),
      true,
    ],
    [
      'retired',
      () => retire(sepoliaWalletId),
      () => ({
        action: 'retire',
        family: 'eip155',
        network: SEPOLIA,
        livemode: false,
        old: `${SEPOLIA}:${WALLET}`,
        new: null,
      }),
      false,
    ],
  ])('leave an entry and an event with exact network and livemode when one is %s', async (_change, make, expected, livemode) => {
    const raw = (await make()).body as { data?: { change_id: string }[]; change_id?: string };
    const id = raw.change_id ?? raw.data?.[0]?.change_id ?? '';

    const [newest] = (await readHistory(`livemode=${String(livemode)}`)).changes;

    expect(newest).toMatchObject({ id, ...expected() });
    const event = await api.dataSource
      .getRepository(EventEntity)
      .findOneByOrFail({ dedupeKey: `destination.changed:${id}` });
    expect(event).toMatchObject({
      type: 'destination.changed',
      merchantId: merchant.id,
      livemode,
      data: { merchant_id: merchant.id, change: newest },
    });
  });

  describe('batching multiple EVM networks with one signature', () => {
    it('sets multiple networks at once (mixed add and change) and orders canonically', async () => {
      const fresh = await api.openMerchant([{ network: BASE, destination: WALLET }]);
      const params = { networks: [BSC, BASE, ETHEREUM], destination: NEW_WALLET };
      const { text } = await bodyOf<{ text: string }>(
        askToSign({ action: 'destination.set', ...params }, fresh),
        200,
      );
      expect(text).toContain('zkpay: set destinations');
      expect(text).toContain('Mode: live');
      expect(text).toContain(`Network: Ethereum (${ETHEREUM}), new`);
      expect(text).toContain(`Network: BNB Smart Chain (${BSC}), new`);
      expect(text).toContain(`Network: Base (${BASE}), replaces ${WALLET}`);

      const signed = await fresh.owner.sign('destination.set', params);
      const { data } = await bodyOf<{ data: ListedDestination[] }>(
        fresh.owner.post('/v2/destinations', { ...params, ...signed }),
        201,
      );
      expect(data.map(({ network, livemode, status }) => [network, livemode, status])).toEqual([
        [ETHEREUM, true, 'active'],
        [BSC, true, 'active'],
        [BASE, true, 'active'],
      ]);
      expect(await listActiveOn(BASE, fresh)).toEqual([NEW_WALLET]);
      expect(await listActiveOn(BSC, fresh)).toEqual([NEW_WALLET]);
      expect(await listActiveOn(ETHEREUM, fresh)).toEqual([NEW_WALLET]);
    });

    it('rejects mixing families, mixing mainnet and testnet, and duplicate networks', async () => {
      expect(
        (
          await refusalOf(
            askToSign({
              action: 'destination.set',
              networks: [BASE, SOLANA_DEVNET],
              destination: NEW_WALLET,
            }),
            400,
          )
        ).code,
      ).toBe('invalid_request');
      expect(
        (
          await refusalOf(
            askToSign({
              action: 'destination.set',
              networks: [BASE, SEPOLIA],
              destination: NEW_WALLET,
            }),
            400,
          )
        ).code,
      ).toBe('invalid_request');
      expect(
        (
          await refusalOf(
            askToSign({
              action: 'destination.set',
              networks: [BASE, 'base'],
              destination: NEW_WALLET,
            }),
            400,
          )
        ).code,
      ).toBe('invalid_request');
    });
  });

  describe('isolating networks and modes', () => {
    it('lets a merchant pin Base only and rejects BNB payment creation', async () => {
      const baseOnly = await api.openMerchant([{ network: BASE, destination: WALLET }]);

      expect(
        await refusalOf(
          baseOnly.liveKey.post('/v2/payments', {
            network: 'bnb',
            asset: 'BNB',
            amount: '1000000000000000',
          }),
          422,
        ),
      ).toMatchObject({ code: 'destination_not_pinned', param: 'destination' });
    });

    it('retires Base Sepolia without retiring Base mainnet even with the same address', async () => {
      const testPayment = await createPayment();
      const livePayment = await bodyOf<{ id: string }>(
        merchant.liveKey.post('/v2/payments', {
          network: 'base',
          asset: 'USDC',
          amount: '10000000',
        }),
        201,
      );

      await retire(sepoliaWalletId);

      expect(await readRetiredAt(testPayment.id)).not.toBeNull();
      expect(await readRetiredAt(livePayment.id)).toBeNull();
    });

    it('does not let a failing testnet RPC block setting a mainnet destination', async () => {
      const realGetReader = api.runtime.getReader.bind(api.runtime);
      const spy = vi.spyOn(api.runtime, 'getReader').mockImplementation((caip2) =>
        caip2 === SEPOLIA ? undefined : realGetReader(caip2),
      );

      try {
        const res = await pin({ networks: [BASE], destination: NEW_WALLET });
        expect(res.status).toBe(201);
        expect(spy).toHaveBeenCalledWith(BASE);
        expect(spy).not.toHaveBeenCalledWith(SEPOLIA);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('replacing one', () => {
    it('replaces the active destination for that network automatically', async () => {
      expect((await pin({ destination: NEW_WALLET })).status).toBe(201);

      expect(await listActiveOn(SEPOLIA)).toEqual([NEW_WALLET]);
      expect(await listActiveOn(BASE)).toEqual([WALLET]);
      expect((await list('status=replaced')).map((destination) => destination.id)).toEqual([
        sepoliaWalletId,
      ]);
    });

    it('rejects a caller-supplied replaces field', async () => {
      const refusal = await refusalOf(
        askToSign({
          action: 'destination.set',
          networks: [SEPOLIA],
          destination: NEW_WALLET,
          replaces: WALLET,
        }),
        400,
      );

      expect(refusal).toMatchObject({ code: 'invalid_request' });
    });

    it('changes nothing when the old one was retired after the owner signed', async () => {
      const params = { networks: [SEPOLIA], destination: NEW_WALLET };
      const signed = await merchant.owner.sign('destination.set', params);
      await retire(sepoliaWalletId);
      const before = await readHistory();

      await bodyOf(merchant.owner.post('/v2/destinations', { ...params, ...signed }), 403);

      expect(await readHistory()).toEqual(before);
      expect(await listActiveOn(SEPOLIA)).toEqual([]);
    });

    it('lets only one wallet take over when two are to do it at the same time', async () => {
      const changes = [NEW_WALLET, UNKNOWN_WALLET].map((destination) => ({ destination }));

      expect(await pinAtOnce(changes)).toEqual([201, 409]);

      expect(await listActiveOn(SEPOLIA)).toHaveLength(1);
    });

    it('gives the payers of the old one no warning', async () => {
      const { id } = await createPayment();

      await pin({ destination: NEW_WALLET });

      expect((await list('status=replaced')).map((destination) => destination.id)).toEqual([
        sepoliaWalletId,
      ]);
      expect(await readRetiredAt(id)).toBeNull();
    });

    it('still lets the owner warn them later, by retiring the old one', async () => {
      const { id } = await createPayment();
      await pin({ destination: NEW_WALLET });

      expect((await retire(sepoliaWalletId)).status).toBe(200);

      expect(await readRetiredAt(id)).not.toBeNull();
      expect(await listActiveOn(SEPOLIA)).toEqual([NEW_WALLET]);
    });
  });

  describe('adding one', () => {
    it('is refused before the owner signs when it is already in use on that network', async () => {
      const refusal = await refusalOf(
        askToSign({
          action: 'destination.set',
          networks: [SEPOLIA],
          destination: WALLET,
        }),
        409,
      );

      expect(refusal).toMatchObject({
        code: 'destination_already_active',
        param: 'params.destination',
      });
    });

    it.each([
      ['cannot take the native coin', REFUSING_WALLET, 422, 'destination_rejects_native'],
      ['cannot be read right now', UNREADABLE_WALLET, 503, 'service_unavailable'],
      ['is not an address', '0x1234', 422, 'destination_invalid'],
      ['is on another network', `eip155:1:${NEW_WALLET}`, 422, 'destination_invalid'],
    ])('is refused before the owner signs when it %s', async (_case, destination, status, code) => {
      const refusal = await refusalOf(
        askToSign({ action: 'destination.set', networks: [SEPOLIA], destination }),
        status,
      );

      expect(refusal.code).toBe(code);
    });

    it('is refused for a network without an open reader', async () => {
      const noReader = vi.spyOn(api.runtime, 'getReader').mockReturnValue(undefined);

      const asked = askToSign({
        action: 'destination.set',
        networks: [SEPOLIA],
        destination: NEW_WALLET,
      });
      const refusal = await refusalOf(asked, 422).finally(() => {
        noReader.mockRestore();
      });

      expect(refusal).toMatchObject({ code: 'network_not_active', param: 'params.destination' });
    });

    it('happens once when it is sent twice at the same time', async () => {
      const change = { destination: NEW_WALLET };

      expect(await pinAtOnce([change, change])).toEqual([201, 409]);
    });

    it('lets only one wallet be added when two are sent at the same time for an open network', async () => {
      const changes = [SOLANA_WALLET, OTHER_SOLANA_WALLET].map((destination) => ({
        networks: [SOLANA_DEVNET],
        destination,
      }));

      expect(await pinAtOnce(changes)).toEqual([201, 409]);

      expect(await listActiveOn(SOLANA_DEVNET)).toHaveLength(1);
    });

    it('puts a retired one back in use, and payers are no longer warned', async () => {
      const { id } = await createPayment();
      await retire(sepoliaWalletId);

      await pin({ destination: WALLET });

      expect(await listActiveOn(SEPOLIA)).toEqual([WALLET]);
      expect(await readRetiredAt(id)).toBeNull();
    });
  });

  describe('retiring one', () => {
    it('warns the payers of every payment on that network that goes to it', async () => {
      const { id } = await createPayment();

      const { retired_at: retiredAt } = await bodyOf<{ retired_at: string }>(
        merchant.owner.post(
          `/v2/destinations/${sepoliaWalletId}/retire`,
          await merchant.owner.sign('destination.retire', { destination_id: sepoliaWalletId }),
        ),
        200,
      );

      expect(await readRetiredAt(id)).toBe(retiredAt);
    });

    it('lists only the channel payments on that network', async () => {
      await createPayment({ amount: '10000000' });
      const channel = await createPayment({ reference_id: 'Counter 1' });
      const account = await createPayment({ kind: 'per_customer', reference_id: 'Customer 7' });
      await bodyOf(
        merchant.liveKey.post('/v2/payments', {
          network: 'base',
          asset: 'USDC',
          reference_id: 'Live Channel',
        }),
        201,
      );
      await pin({ destination: NEW_WALLET });
      await createPayment();

      const answer = await retire(sepoliaWalletId);

      expect(answer.body).toMatchObject({
        network: SEPOLIA,
        livemode: false,
        channel_payments: {
          total: 2,
          data: [
            { id: account.id, ref: account.ref, kind: 'per_customer', reference_id: 'Customer 7' },
            { id: channel.id, ref: channel.ref, kind: 'per_customer', reference_id: 'Counter 1' },
          ],
        },
      });
    });

    it("is refused for another merchant's wallet, which stays in use", async () => {
      const other = await api.openMerchant([{ network: SEPOLIA, destination: NEW_WALLET }]);
      const otherId = other.destinationIds[0] ?? '';

      await bodyOf(askToSign({ action: 'destination.retire', destination_id: otherId }), 404);
      await bodyOf(
        merchant.owner.post(`/v2/destinations/${otherId}/retire`, {
          action_nonce: 'a'.repeat(96),
          action_signature: '0x00',
        }),
        404,
      );

      expect(await listActiveOn(SEPOLIA, other)).toEqual([NEW_WALLET]);
    });

    it('and setting another for a different network at the same time both last', async () => {
      const [retired, added] = await Promise.all([
        retire(sepoliaWalletId),
        pin({ networks: [SOLANA_DEVNET], destination: SOLANA_WALLET }),
      ]);

      expect([retired.status, added.status]).toEqual([200, 201]);
      expect(await listActiveOn(SEPOLIA)).toEqual([]);
      expect(await listActiveOn(SOLANA_DEVNET)).toEqual([SOLANA_WALLET.toLowerCase()]);
    });
  });
});
