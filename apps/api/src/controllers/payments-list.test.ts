import type { PaymentEntity } from '@app/db';
import { encodeId } from '@zkpay/core';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  SEPOLIA,
  bodyOf,
  refusalOf,
  startApi,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import {
  ETH,
  USDC,
  arrivalAt,
  insertPayment,
  recordTransfers,
  sweepOf,
} from '../../../../test/payments.js';

interface Page {
  readonly data: readonly { readonly id: string }[];
  readonly next_cursor: string | null;
}

const USDC_ON_ETHEREUM = 'eip155:1/erc20:0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48';

describe('GET /v2/payments', () => {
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

  const insert = (change: Partial<PaymentEntity> = {}): Promise<PaymentEntity> =>
    insertPayment(api.dataSource, { merchantId: merchant.id, ...change });

  const list = (query = '', caller: Caller = merchant.owner): Promise<Page> =>
    bodyOf<Page>(caller.get(`/v2/payments${query}`), 200);

  const idsIn = ({ data }: Page): string[] => data.map(({ id }) => id);

  const idOf = ({ idBytes }: PaymentEntity): string => encodeId(idBytes);

  const listAll = async (query: string): Promise<string[]> => {
    const ids: string[] = [];
    let page = await list(`?${query}`);
    ids.push(...idsIn(page));
    while (page.next_cursor !== null) {
      page = await list(`?${query}&cursor=${encodeURIComponent(page.next_cursor)}`);
      ids.push(...idsIn(page));
    }
    return ids;
  };

  describe('page by page', () => {
    const readOrder = async (): Promise<string[]> => {
      const rows = await api.dataSource.query<{ id_bytes: Buffer }[]>(
        'SELECT id_bytes FROM payments WHERE merchant_id = $1 ORDER BY created_at DESC, digest DESC',
        [merchant.id],
      );
      return rows.map((row) => encodeId(row.id_bytes));
    };

    beforeEach(async () => {
      const variety = [
        { status: 'paid' },
        { status: 'waiting', asset: ETH },
        { status: 'waiting', kind: 'per_customer' },
        { status: 'paid', livemode: false },
      ];
      for (let position = 0; position < 12; position += 1) {
        const { digest } = await insert(variety[position % variety.length]);
        await api.dataSource.query(
          `UPDATE payments
           SET created_at = timestamptz '2026-12-01T00:00:00Z' + $2 * interval '1 microsecond'
           WHERE digest = $1`,
          [digest, Math.floor(position / 2)],
        );
      }
    });

    it.each([1, 2, 3, 5, 100])('gives every payment once, newest first, %i at a time', async (limit) => {
      expect(await listAll(`limit=${String(limit)}`)).toEqual(await readOrder());
    });

    it('goes on where it was when payments come in and change', async () => {
      const order = await readOrder();
      const first = await list('?limit=4');

      await insert();
      await api.dataSource.query(`UPDATE payments SET status = 'overpaid' WHERE merchant_id = $1`, [
        merchant.id,
      ]);

      const cursor = encodeURIComponent(first.next_cursor ?? '');
      const rest = await list(`?limit=100&cursor=${cursor}`);
      expect([...idsIn(first), ...idsIn(rest)]).toEqual(order);
    });

    it('sends 25 when the caller does not say how many', async () => {
      for (let count = 12; count < 27; count += 1) await insert();

      expect((await list()).data).toHaveLength(25);
    });

    it('has no cursor on the last page', async () => {
      expect((await list('?limit=12')).next_cursor).toBeNull();
    });

    it('refuses a cursor that it did not give out', async () => {
      const foreign = Buffer.from(JSON.stringify({ list: 'forwards', id: '1' })).toString('base64url');

      for (const cursor of ['garbage', '%00', foreign]) {
        expect(await refusalOf(merchant.owner.get(`/v2/payments?cursor=${cursor}`), 400)).toMatchObject({
          code: 'invalid_request',
          param: 'cursor',
        });
      }
    });
  });

  describe('with a filter', () => {
    it.each<[string, Partial<PaymentEntity>, Partial<PaymentEntity>]>([
      ['status=paid', { status: 'paid' }, { status: 'waiting' }],
      ['status=held', { status: 'held' }, { status: 'paid' }],
      ['kind=per_customer', { kind: 'per_customer' }, { kind: 'single' }],
      ['livemode=false', { livemode: false }, { livemode: true }],
      ['network=base', {}, { network: 'eip155:1', asset: USDC_ON_ETHEREUM }],
      ['network=eip155:8453', {}, { network: 'eip155:1', asset: USDC_ON_ETHEREUM }],
      ['asset=ETH', { asset: ETH }, { asset: USDC }],
      [`asset=${USDC.toUpperCase().replace('EIP155', 'eip155').replace('ERC20:0X', 'erc20:0x')}`, {}, { asset: ETH }],
      ['asset=usdc&network=base', {}, { network: 'eip155:1', asset: USDC_ON_ETHEREUM }],
      ['reference_id=ORD-1', { referenceId: 'ORD-1' }, { referenceId: 'ord-1' }],
      ['created_from=2026-12-02T00:00:00Z', { createdAt: new Date('2026-12-02T00:00:00Z') }, { createdAt: new Date('2026-12-01T23:59:59Z') }],
      ['created_to=2026-12-02T07:00:00%2B07:00', { createdAt: new Date('2026-12-01T23:59:59Z') }, { createdAt: new Date('2026-12-02T00:00:00Z') }],
      ['status=paid&kind=per_customer', { status: 'paid', kind: 'per_customer' }, { status: 'paid' }],
    ])('?%s gives only what fits', async (query, fits, doesNot) => {
      const payment = await insert(fits);
      await insert(doesNot);

      expect(idsIn(await list(`?${query}`))).toEqual([idOf(payment)]);
    });

    it('pages through what fits', async () => {
      for (let count = 0; count < 5; count += 1) {
        await insert({ status: 'paid' });
        await insert({ status: 'waiting' });
      }

      const all = await listAll('status=paid&limit=2');

      expect(new Set(all).size).toBe(5);
      expect(all).toHaveLength(5);
    });

    it('gives nothing when nothing fits', async () => {
      await insert();

      expect(await list('?status=overpaid')).toEqual({ data: [], next_cursor: null });
    });

    it.each([
      ['status=payed', 'status'],
      ['kind=recurring', 'kind'],
      ['network=bitcoin', 'network'],
      ['asset=DOGE', 'asset'],
      ['asset=solana:unknown/token:x', 'asset'],
      ['livemode=xyz', 'livemode'],
      ['created_from=yesterday', 'created_from'],
      ['created_to=2026-13-01T00:00:00Z', 'created_to'],
      ['exception=late_night', 'exception'],
      ['limit=0', 'limit'],
      ['limit=101', 'limit'],
      ['limit=ten', 'limit'],
      ['referenceId=ORD-1', 'referenceId'],
      ['reference_id=%00', 'reference_id'],
      ['q=a&q=b', 'q'],
      ['q=%00', 'q'],
    ])('?%s is refused', async (query, param) => {
      expect(await refusalOf(merchant.owner.get(`/v2/payments?${query}`), 400)).toMatchObject({
        code: 'invalid_request',
        param,
      });
    });
  });

  describe('of payments that need a decision', () => {
    it.each<[string, Partial<PaymentEntity>]>([
      ['partial', { amountStatus: 'partial', status: 'partial' }],
      ['overpaid', { exceptions: ['overpaid'] }],
      ['late', { exceptions: ['late'] }],
      ['wrong_asset', { exceptions: ['wrong_asset'] }],
      ['wrong_network', { exceptions: ['held', 'wrong_network'] }],
      ['held', { exceptions: ['held'] }],
      ['forward_failed', { exceptions: ['forward_failed'] }],
      ['below_minimum', { exceptions: ['below_minimum'] }],
    ])('finds those that are %s, alone and with the others', async (exception, change) => {
      const payment = await insert(change);
      const other = await insert({ exceptions: exception === 'late' ? ['overpaid'] : ['late'] });
      await insert({ status: 'paid', amountStatus: 'paid' });

      expect(idsIn(await list(`?exception=${exception}`))).toEqual([idOf(payment)]);
      expect(idsIn(await list('?exception=any'))).toEqual([idOf(other), idOf(payment)]);
    });

    it('gives them newest first, page by page', async () => {
      const ids: string[] = [];
      for (const exceptions of [['late'], ['held'], ['late'], ['late', 'overpaid'], ['held']]) {
        ids.unshift(idOf(await insert({ exceptions })));
      }

      expect(await listAll('exception=any&limit=2')).toEqual(ids);
    });

    it.each(['q=ORD-1', 'reference_id=ORD-1', 'status=paid'])(
      'finds only those that also pass %s',
      async (filter) => {
        const passing = { referenceId: 'ORD-1', status: 'paid' };
        const late = await insert({ ...passing, exceptions: ['late'] });
        await insert(passing);
        await insert({ exceptions: ['late'] });

        expect(idsIn(await list(`?exception=any&${filter}`))).toEqual([idOf(late)]);
        expect(idsIn(await list(`?exception=late&${filter}`))).toEqual([idOf(late)]);
        expect(idsIn(await list(`?exception=held&${filter}`))).toEqual([]);
      },
    );

    it('leaves out a payment once it is decided, until the decision is taken back', async () => {
      const id = idOf(await insert({ exceptions: ['overpaid'] }));
      const decide = (resolution: string | null) =>
        bodyOf(merchant.owner.post(`/v2/payments/${id}/resolution`, { resolution }), 200);

      await decide('ignored');
      expect(idsIn(await list('?exception=any'))).toEqual([]);

      await decide(null);
      expect(idsIn(await list('?exception=any'))).toEqual([id]);
    });
  });

  describe('that a search finds', () => {
    const search = async (text: string, more = ''): Promise<string[]> =>
      idsIn(await list(`?q=${encodeURIComponent(text)}${more}`));

    let payment: PaymentEntity;

    beforeEach(async () => {
      payment = await insert({ referenceId: 'ORD-4411' });
      await insert({ referenceId: 'ORD-4412' });
    });

    it.each<[string, () => string]>([
      ['the id', () => idOf(payment)],
      ['the id as a QR code holds it', () => idOf(payment).toUpperCase()],
      ['the digest', () => payment.digest.toString('hex')],
      ['the digest with 0x', () => `0x${payment.digest.toString('hex')}`],
      ['the short code', () => `${payment.ref.slice(0, 5)}-${payment.ref.slice(5)}`],
      ['the short code as someone reads it out', () => ` ${payment.ref.toLowerCase().replaceAll('0', 'o')} `],
      ['the deposit address', () => payment.depositAddress],
      ['the deposit address in capitals', () => `0x${payment.depositAddress.slice(2).toUpperCase()}`],
      ['the reference id', () => 'ORD-4411'],
      ['the reference id in other letters', () => ' ord-4411 '],
    ])('by %s', async (_form, text) => {
      expect(await search(text())).toEqual([idOf(payment)]);
    });

    it('by the hash of an arrival or of the forward', async () => {
      const [arrivalHash, sweepHash] = [`0x${'a1'.repeat(32)}`, `0x${'b2'.repeat(32)}`];
      await recordTransfers(
        api.dataSource,
        payment,
        arrivalAt(payment, { txHash: arrivalHash }),
        sweepOf(payment, { txHash: sweepHash }),
      );

      expect(await search(arrivalHash)).toEqual([idOf(payment)]);
      expect(await search(sweepHash.toUpperCase().replace('0X', '0x'))).toEqual([idOf(payment)]);
    });

    it('once, when the text fits in two ways', async () => {
      const twice = await insert();
      await api.dataSource.query('UPDATE payments SET reference_id = $2 WHERE digest = $1', [
        twice.digest,
        twice.ref,
      ]);

      expect(await search(twice.ref)).toEqual([idOf(twice)]);
    });

    it('page by page, when many share a reference', async () => {
      for (let count = 0; count < 5; count += 1) await insert({ referenceId: 'subscription' });

      const all = await listAll('q=subscription&limit=2');

      expect(all).toHaveLength(5);
      expect(new Set(all).size).toBe(5);
    });

    it('only if it also passes the filters', async () => {
      expect(await search('ORD-4411', '&status=paid')).toEqual([]);
      expect(await search('ORD-4411', '&status=waiting')).toEqual([idOf(payment)]);
    });

    it.each(['ORD', '4411', '0x', 'zkpay1', '%', "' OR 1=1 --"])(
      'not by "%s", which is no whole name of a payment',
      async (text) => {
        expect(await search(text)).toEqual([]);
      },
    );
  });

  describe('for different callers', () => {
    it.each(['', '?reference_id=ORD-1', '?exception=any', '?q=ORD-1'])(
      'is what the mode of a key allows, also with "%s"',
      async (query) => {
        const both = { referenceId: 'ORD-1', exceptions: ['late'] };
        const live = idOf(await insert({ ...both, livemode: true }));
        const test = idOf(await insert({ ...both, livemode: false }));

        expect(idsIn(await list(query, merchant.liveKey))).toEqual([live]);
        expect(idsIn(await list(query, merchant.testKey))).toEqual([test]);
        expect(idsIn(await list(query, merchant.owner))).toEqual([test, live]);
      },
    );

    it('refuses a key that asks for the other mode', async () => {
      const refusal = await refusalOf(merchant.testKey.get('/v2/payments?livemode=true'), 403);

      expect(refusal).toMatchObject({
        code: 'forbidden',
        details: { reason: 'key_mode_mismatch' },
      });
    });

    it('never holds a payment of another merchant or of nobody', async () => {
      const txHash = `0x${'c3'.repeat(32)}`;
      const other = await api.openMerchant();
      const foreign = await insertPayment(api.dataSource, {
        merchantId: other.id,
        referenceId: 'ORD-1',
        exceptions: ['held'],
      });
      await insertPayment(api.dataSource);
      await recordTransfers(api.dataSource, foreign, arrivalAt(foreign, { txHash }));

      const searches = [idOf(foreign), foreign.ref, foreign.depositAddress, txHash, 'ORD-1'];
      const queries = ['', '?reference_id=ORD-1', '?exception=any', '?status=paid'].concat(
        searches.map((text) => `?q=${text}`),
      );
      for (const query of queries) {
        for (const caller of [merchant.owner, merchant.liveKey, merchant.testKey]) {
          expect((await list(query, caller)).data, query).toEqual([]);
        }
      }
    });
  });

  it('shows each payment as its owner sees it', async () => {
    const { data } = await bodyOf<{ data: unknown[] }>(
      insert({ referenceId: 'ORD-1' }).then(() => merchant.owner.get('/v2/payments')),
      200,
    );

    expect(data).toEqual([
      expect.objectContaining({
        network: 'eip155:8453',
        asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        amount: '100',
        checkout_url: expect.stringMatching(/^https:\/\/pay\.zkpay\.cc\/p\/zkpay1/) as string,
        owner: expect.objectContaining({ reference_id: 'ORD-1', resolution: null }) as unknown,
      }),
    ]);
  });

  it('finds nothing on a network that has no payments', async () => {
    await insert();

    expect((await list(`?network=${SEPOLIA}`)).data).toEqual([]);
  });
});
