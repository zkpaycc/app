import { EventEntity, MerchantActionEntity } from '@app/db';
import { mintId } from '@zkpay/sdk/mint';
import type { Response } from 'supertest';
import { recoverMessageAddress, type Hex } from 'viem';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  REFUSING_WALLET,
  SEPOLIA,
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

const NEW_WALLET = `0x${'22'.repeat(20)}`;
const UNKNOWN_WALLET = `0x${'33'.repeat(20)}`;
const SOLANA_WALLET = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
const OTHER_SOLANA_WALLET = 'US517G5965aydkZ46HS38QLi7UQiSojurfbQfKCELFx';
const USDC_ON_SEPOLIA = 'eip155:84532/erc20:0x036cbd53842c5426634e7929541ec2318f3dcf7e';

interface ListedDestination {
  readonly id: string;
  readonly family: string;
  readonly destination: string;
  readonly status: string;
  readonly owner_signature: string;
  readonly signed_text: string;
  readonly signed_by: string;
}

describe('destinations', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let walletId: string;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    merchant = await api.openMerchant([WALLET]);
    walletId = merchant.destinationIds[0] ?? '';
  });

  afterAll(async () => {
    await api.close();
  });

  const pin = async (change: Body, { owner } = merchant) => {
    const params = { family: 'eip155', ...change };
    const signed = await owner.sign('destination.set', params);
    return owner.post('/v2/destinations', { ...params, ...signed });
  };

  /** Every request has read the destinations before the first one can change them. */
  const pinAtOnce = async (changes: readonly Body[]): Promise<number[]> => {
    const signed = await Promise.all(
      changes.map(async (change) => {
        const params = { family: 'eip155', ...change };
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

  const list = async (status = '', { owner } = merchant): Promise<ListedDestination[]> => {
    const { data } = await bodyOf<{ data: ListedDestination[] }>(
      owner.get(`/v2/destinations${status === '' ? '' : `?status=${status}`}`),
      200,
    );
    return data;
  };

  const listActive = async (team = merchant): Promise<string[]> =>
    (await list('active', team)).map(({ destination }) =>
      destination.slice(destination.lastIndexOf(':') + 1).toLowerCase(),
    );

  const readHistory = async () => {
    const { data } = await bodyOf<{ data: unknown[] }>(
      merchant.owner.get('/v2/destinations/changes'),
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

  const createPayment = (terms: Body = {}) =>
    bodyOf<{ id: string; ref: string }>(
      merchant.testKey.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        destination: WALLET,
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

  it('are the only wallets that a key can register an id for', async () => {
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
    const { id } = await bodyOf<{ id: string }>(pin({ destination: NEW_WALLET }), 201);

    const [newest] = await list();

    const { address } = merchant.owner.account;
    expect(newest).toMatchObject({
      id,
      family: 'eip155',
      destination: `eip155:1:${NEW_WALLET}`,
      status: 'active',
      signed_by: `eip155:8453:${address.toLowerCase()}`,
    });
    expect(newest?.signed_text).toContain(`New destination: ${NEW_WALLET}`);
    expect(newest?.signed_text).toContain(`Replaces: ${WALLET}`);
    const signer = await recoverMessageAddress({
      message: newest?.signed_text ?? '',
      signature: newest?.owner_signature as Hex,
    });
    expect(signer).toBe(address);
  });

  it('are shown only to their own merchant', async () => {
    const other = await api.openMerchant([NEW_WALLET]);

    expect(await listActive()).toEqual([WALLET]);
    expect(await listActive(other)).toEqual([NEW_WALLET]);
    const { data } = await bodyOf<{ data: Body[] }>(
      other.owner.get('/v2/destinations/changes'),
      200,
    );
    expect(data.map(({ new: added }) => added)).toEqual([`eip155:1:${NEW_WALLET}`]);
  });

  it('are not listed by a status that does not exist', async () => {
    const refusal = await refusalOf(merchant.owner.get('/v2/destinations?status=pending'), 400);

    expect(refusal).toMatchObject({ code: 'invalid_request', param: 'status' });
  });

  it.each<[change: string, make: () => PromiseLike<Response>, expected: () => Body]>([
    [
      'added for a new family',
      () => pin({ family: 'solana', destination: SOLANA_WALLET }),
      () => ({
        action: 'add',
        family: 'solana',
        old: null,
        new: `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp:${SOLANA_WALLET}`,
      }),
    ],
    [
      'replaced automatically',
      () => pin({ destination: NEW_WALLET }),
      () => ({
        action: 'change',
        family: 'eip155',
        old: `eip155:1:${WALLET}`,
        new: `eip155:1:${NEW_WALLET}`,
      }),
    ],
    [
      'retired',
      () => retire(walletId),
      () => ({ action: 'retire', family: 'eip155', old: `eip155:1:${WALLET}`, new: null }),
    ],
  ])('leave an entry and an event when one is %s', async (_change, make, expected) => {
    const { change_id: id } = (await make()).body as { change_id: string };

    const [newest] = (await readHistory()).changes;

    expect(newest).toMatchObject({ id, ...expected() });
    const event = await api.dataSource
      .getRepository(EventEntity)
      .findOneByOrFail({ dedupeKey: `destination.changed:${id}` });
    expect(event).toMatchObject({
      type: 'destination.changed',
      merchantId: merchant.id,
      data: { merchant_id: merchant.id, change: newest },
    });
  });

  describe('replacing one', () => {
    it('replaces the active destination for the family automatically', async () => {
      expect((await pin({ destination: NEW_WALLET })).status).toBe(201);

      expect(await listActive()).toEqual([NEW_WALLET]);
      expect((await list('replaced')).map((destination) => destination.id)).toEqual([walletId]);
    });

    it('rejects a caller-supplied replaces field', async () => {
      const refusal = await refusalOf(
        askToSign({
          action: 'destination.set',
          family: 'eip155',
          destination: NEW_WALLET,
          replaces: WALLET,
        }),
        400,
      );

      expect(refusal).toMatchObject({ code: 'invalid_request' });
    });

    it('changes nothing when the old one was retired after the owner signed', async () => {
      const params = { family: 'eip155', destination: NEW_WALLET };
      const signed = await merchant.owner.sign('destination.set', params);
      await retire(walletId);
      const before = await readHistory();

      await bodyOf(merchant.owner.post('/v2/destinations', { ...params, ...signed }), 403);

      expect(await readHistory()).toEqual(before);
      expect(await listActive()).toEqual([]);
    });

    it('lets only one wallet take over when two are to do it at the same time', async () => {
      const changes = [NEW_WALLET, UNKNOWN_WALLET].map((destination) => ({ destination }));

      expect(await pinAtOnce(changes)).toEqual([201, 409]);

      expect(await listActive()).toHaveLength(1);
      expect((await readHistory()).changes).toHaveLength(2);
    });

    it('gives the payers of the old one no warning', async () => {
      const { id } = await createPayment();

      await pin({ destination: NEW_WALLET });

      expect((await list('replaced')).map((destination) => destination.id)).toEqual([walletId]);
      expect(await readRetiredAt(id)).toBeNull();
    });

    it('still lets the owner warn them later, by retiring the old one', async () => {
      const { id } = await createPayment();
      await pin({ destination: NEW_WALLET });

      expect((await retire(walletId)).status).toBe(200);

      expect(await readRetiredAt(id)).not.toBeNull();
      expect(await listActive()).toEqual([NEW_WALLET]);
    });
  });

  describe('adding one', () => {
    it('is refused before the owner signs when it is already in use', async () => {
      const refusal = await refusalOf(
        askToSign({
          action: 'destination.set',
          family: 'eip155',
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
      ['is on a network zkpay does not know', `eip155:999999:${NEW_WALLET}`, 422, 'destination_invalid'],
    ])('is refused before the owner signs when it %s', async (_case, destination, status, code) => {
      const refusal = await refusalOf(
        askToSign({ action: 'destination.set', family: 'eip155', destination }),
        status,
      );

      expect(refusal.code).toBe(code);
    });

    it('checks every network of the family that is open, whichever one the owner names', async () => {
      const refusal = await refusalOf(
        askToSign({
          action: 'destination.set',
          family: 'eip155',
          destination: `eip155:11155111:${REFUSING_WALLET}`,
        }),
        422,
      );

      expect(refusal.code).toBe('destination_rejects_native');
    });

    it('is refused for a family without an open network', async () => {
      const noReader = vi.spyOn(api.runtime, 'getReader').mockReturnValue(undefined);

      const asked = askToSign({
        action: 'destination.set',
        family: 'eip155',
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

      expect((await readHistory()).changes).toHaveLength(2);
    });

    it('lets only one wallet be added when two are sent at the same time for an open family', async () => {
      const changes = [SOLANA_WALLET, OTHER_SOLANA_WALLET].map((destination) => ({
        family: 'solana',
        destination,
      }));

      expect(await pinAtOnce(changes)).toEqual([201, 409]);

      const solanaActive = (await list('active')).filter(({ family }) => family === 'solana');
      expect(solanaActive).toHaveLength(1);
    });

    it('puts a retired one back in use, and payers are no longer warned', async () => {
      const { id } = await createPayment();
      await retire(walletId);

      await pin({ destination: WALLET });

      expect(await listActive()).toEqual([WALLET]);
      expect(await readRetiredAt(id)).toBeNull();
    });
  });

  describe('retiring one', () => {
    it('warns the payers of every payment that goes to it', async () => {
      const { id } = await createPayment();

      const { retired_at: retiredAt } = await bodyOf<{ retired_at: string }>(
        merchant.owner.post(
          `/v2/destinations/${walletId}/retire`,
          await merchant.owner.sign('destination.retire', { destination_id: walletId }),
        ),
        200,
      );

      expect(await readRetiredAt(id)).toBe(retiredAt);
    });

    it('lists the channel payments that can still be paid again', async () => {
      await createPayment({ amount: '10000000' });
      const channel = await createPayment({ reference_id: 'Counter 1' });
      const account = await createPayment({ kind: 'per_customer', reference_id: 'Customer 7' });
      await pin({ destination: NEW_WALLET });
      await createPayment({ destination: NEW_WALLET });

      const answer = await retire(walletId);

      expect(answer.body).toMatchObject({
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
      const other = await api.openMerchant([NEW_WALLET]);

      await bodyOf(
        askToSign({ action: 'destination.retire', destination_id: other.destinationIds[0] }),
        404,
      );
      await bodyOf(
        merchant.owner.post(`/v2/destinations/${other.destinationIds[0] ?? ''}/retire`, {
          action_nonce: 'a'.repeat(96),
          action_signature: '0x00',
        }),
        404,
      );

      expect(await listActive(other)).toEqual([NEW_WALLET]);
    });

    it('and setting another for a different family at the same time both last', async () => {
      const [retired, added] = await Promise.all([
        retire(walletId),
        pin({ family: 'solana', destination: SOLANA_WALLET }),
      ]);

      expect([retired.status, added.status]).toEqual([200, 201]);
      expect(await listActive()).toEqual([SOLANA_WALLET.toLowerCase()]);
      expect((await readHistory()).changes).toHaveLength(3);
    });
  });
});
