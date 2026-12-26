import { randomBytes } from 'node:crypto';
import {
  TransferEntity,
  applyTransitions,
  type PaymentEntity,
} from '@app/db';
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
import { ETH, USDC, insertPayment, recordTransfers, sweepOf } from '../../../../test/payments.js';

interface Forward {
  readonly network: string;
  readonly tx_hash: string;
  readonly asset: string;
  readonly destination: string;
  readonly swept_by: string | null;
  readonly block_time: string;
  readonly gross_amount: string;
  readonly fee_amount: string;
  readonly net_amount: string;
  readonly payments: readonly {
    readonly id: string;
    readonly digest: string;
    readonly ref: string;
    readonly reference_id: string | null;
    readonly merchant_amount: string;
    readonly fee_amount: string;
  }[];
}

interface Page {
  readonly data: readonly Forward[];
  readonly next_cursor: string | null;
}

const SHOWN_USDC = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const WALLET_A = `0x${'aa'.repeat(20)}`;
const WALLET_B = `0x${'bb'.repeat(20)}`;

describe('GET /v2/forwards', () => {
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

  const hash = (): string => `0x${randomBytes(32).toString('hex')}`;

  const insert = (change: Partial<PaymentEntity> = {}): Promise<PaymentEntity> =>
    insertPayment(api.dataSource, { merchantId: merchant.id, ...change });

  const list = (query = '', caller: Caller = merchant.owner): Promise<Page> =>
    bodyOf<Page>(caller.get(`/v2/forwards${query}`), 200);

  const listAll = async (query: string): Promise<Forward[]> => {
    const forwards: Forward[] = [];
    let page = await list(`?${query}`);
    forwards.push(...page.data);
    while (page.next_cursor !== null) {
      page = await list(`?${query}&cursor=${encodeURIComponent(page.next_cursor)}`);
      forwards.push(...page.data);
    }
    return forwards;
  };

  const sweepTogether = async (
    sweeps: readonly (readonly [PaymentEntity, Partial<TransferEntity>?])[],
    txHash = hash(),
  ): Promise<string> => {
    await api.dataSource.transaction(async (manager) => {
      const saved = await manager.getRepository(TransferEntity).save(
        sweeps.map(([payment, change], index) => ({
          ...sweepOf(payment, { txHash, source: `log:${String(index)}`, ...change }),
        })),
      );
      await applyTransitions(
        manager,
        sweeps.map(([payment]) => payment.digest),
        saved,
      );
    });
    return txHash;
  };

  it('shows what a transaction brought, and from which payments', async () => {
    const [first, second] = [await insert({ referenceId: 'ORD-1' }), await insert()];
    const txHash = await sweepTogether([
      [first, { amount: '99', feeAmount: '1', fromAddress: WALLET_A }],
      [second, { amount: '198', feeAmount: '2', fromAddress: WALLET_A }],
    ]);

    const { data } = await list();

    const member = (payment: PaymentEntity, net: string, fee: string) => ({
      id: encodeId(payment.idBytes),
      digest: payment.digest.toString('hex'),
      ref: `${payment.ref.slice(0, 5)}-${payment.ref.slice(5)}`,
      reference_id: payment.referenceId,
      merchant_amount: net,
      fee_amount: fee,
    });
    expect(data).toEqual([
      {
        network: 'eip155:8453',
        tx_hash: txHash,
        asset: SHOWN_USDC,
        destination: 'eip155:8453:0x1111111111111111111111111111111111111111',
        swept_by: '0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa',
        block_time: '2026-01-01T00:00:00Z',
        gross_amount: '300',
        fee_amount: '3',
        net_amount: '297',
        payments: [member(first, '99', '1'), member(second, '198', '2')].toSorted((a, b) =>
          a.digest < b.digest ? -1 : 1,
        ),
      },
    ]);
  });

  it('shows each wallet that a transaction paid', async () => {
    const [toA, toB] = [
      await insert({ destinationCaip10: `eip155:8453:${WALLET_A}` }),
      await insert({ destinationCaip10: `eip155:8453:${WALLET_B}` }),
    ];
    await sweepTogether([
      [toA, { amount: '40' }],
      [toB, { amount: '60' }],
    ]);

    const { data } = await list();

    expect(
      data
        .map((forward) => [forward.destination.toLowerCase(), forward.net_amount, forward.payments.length])
        .toSorted(),
    ).toEqual([
      [`eip155:8453:${WALLET_A}`, '40', 1],
      [`eip155:8453:${WALLET_B}`, '60', 1],
    ]);
  });

  it('names the wallet on the network where the money arrived', async () => {
    const payment = await insert({ destinationCaip10: `eip155:8453:${WALLET_A}` });
    await sweepTogether([
      [payment, { network: 'eip155:1', asset: 'eip155:1/slip44:60', depositBytes: payment.depositBytes }],
    ]);

    expect((await list()).data).toMatchObject([
      { network: 'eip155:1', destination: 'eip155:1:0xaAaAaAaaAaAaAaaAaAAAAAAAAaaaAaAaAaaAaaAa' },
    ]);
  });

  it('adds up a transaction whose payments become final one after the other', async () => {
    const payments = [await insert(), await insert(), await insert()];
    const txHash = hash();
    await Promise.all(
      payments.map((payment, index) =>
        recordTransfers(
          api.dataSource,
          payment,
          sweepOf(payment, { txHash, source: `log:${String(index)}` }),
        ),
      ),
    );

    const { data } = await list();

    expect(data).toMatchObject([{ gross_amount: '300', fee_amount: '3', net_amount: '297' }]);
    expect(data[0]?.payments).toHaveLength(3);
  });

  it.each<[string, Partial<TransferEntity>]>([
    ['not final yet', { status: 'detected' }],
    ['refused by the destination', { match: 'deferred' }],
  ])('leaves out a sweep that is %s', async (_state, change) => {
    await sweepTogether([[await insert(), change]]);

    expect((await list()).data).toEqual([]);
  });

  it('leaves out what a transaction held back beside what it forwarded', async () => {
    const [forwarded, heldBack] = [await insert(), await insert()];
    await sweepTogether([[forwarded], [heldBack, { match: 'deferred' }]]);

    const { data } = await list();

    expect(data).toMatchObject([{ payments: [{ id: encodeId(forwarded.idBytes) }] }]);
  });

  describe('page by page', () => {
    beforeEach(async () => {
      const second = new Date('2026-02-01T00:00:00Z');
      const blockTime = new Date('2026-02-01T00:00:00.500Z');
      const [usdc, eth] = [await insert(), await insert({ asset: ETH })];
      const toA = await insert({ destinationCaip10: `eip155:8453:${WALLET_A}` });
      const toB = await insert({ destinationCaip10: `eip155:8453:${WALLET_B}` });
      await sweepTogether([
        [usdc, { blockTime }],
        [toA, { blockTime }],
        [toB, { blockTime }],
        [eth, { blockTime }],
      ]);
      for (const time of [second, second, blockTime, new Date('2026-01-15T00:00:00Z')]) {
        await sweepTogether([[await insert(), { blockTime: time }]]);
      }
    });

    it.each([1, 2, 3, 100])('gives every forward once, newest first, %i at a time', async (limit) => {
      const forwards = await listAll(`limit=${String(limit)}`);

      const names = forwards.map(({ tx_hash: tx, asset, destination }) => [tx, asset, destination].join());
      expect(names).toHaveLength(8);
      expect(new Set(names).size).toBe(8);
      const times = forwards.map(({ block_time: time }) => time);
      expect(times).toEqual(times.toSorted().toReversed());
    });

    it('goes on after a transaction that forwarded more payments than a page has entries', async () => {
      const blockTime = new Date('2026-03-01T00:00:00Z');
      const payments = await Promise.all(Array.from({ length: 5 }, () => insert()));
      const txHash = await sweepTogether(payments.map((payment) => [payment, { blockTime }]));

      const forwards = await listAll('limit=1');

      expect(forwards).toHaveLength(9);
      expect(forwards[0]).toMatchObject({ tx_hash: txHash, net_amount: '495' });
    });

    it('goes on within a transaction that forwarded more assets than a page has entries', async () => {
      const blockTime = new Date('2026-03-01T00:00:00Z');
      const payment = await insert();
      const assets = ['a1', 'b2', 'c3', 'd4', 'e5'].map(
        (byte) => `eip155:8453/erc20:0x${byte.repeat(20)}`,
      );
      await sweepTogether(assets.map((asset) => [payment, { asset, blockTime }]));

      const forwards = await listAll('limit=1');

      expect(forwards).toHaveLength(13);
      expect(forwards.slice(0, 5).map(({ asset }) => asset.toLowerCase()).toSorted()).toEqual(assets);
    });

    it('goes on after transactions that forwarded live and test payments', async () => {
      const blockTime = new Date('2026-03-01T00:00:00Z');
      for (let i = 0; i < 5; i += 1) {
        await sweepTogether([
          [await insert(), { blockTime }],
          [await insert({ livemode: false }), { blockTime }],
        ]);
      }

      expect(await listAll('limit=2')).toHaveLength(13);
    });

    it('refuses a cursor of another list', async () => {
      await insert();
      const { next_cursor: foreign } = await bodyOf<Page>(
        merchant.owner.get('/v2/payments?limit=1'),
        200,
      );

      expect(
        await refusalOf(merchant.owner.get(`/v2/forwards?cursor=${foreign ?? ''}`), 400),
      ).toMatchObject({ code: 'invalid_request', param: 'cursor' });
    });

    it('refuses a cursor with text that Postgres cannot take', async () => {
      const after = { time: '0', txHash: '0x\0', asset: USDC, destination: WALLET_A };
      const text = JSON.stringify({ list: 'forwards', after });
      const cursor = Buffer.from(text).toString('base64url');

      expect(
        await refusalOf(merchant.owner.get(`/v2/forwards?cursor=${cursor}`), 400),
      ).toMatchObject({ code: 'invalid_request', param: 'cursor' });
    });
  });

  describe('with a filter', () => {
    beforeEach(async () => {
      await sweepTogether([[await insert(), { blockTime: new Date('2026-03-01T00:00:00Z') }]]);
      await sweepTogether([
        [
          await insert({ network: 'eip155:1', asset: 'eip155:1/slip44:60', livemode: false }),
          { blockTime: new Date('2026-04-01T00:00:00Z') },
        ],
      ]);
    });

    it.each([
      ['network=base', ['eip155:8453']],
      ['network=eip155:1', ['eip155:1']],
      ['asset=USDC', ['eip155:8453']],
      ['asset=eth&network=ethereum', ['eip155:1']],
      [`asset=${SHOWN_USDC}`, ['eip155:8453']],
      ['livemode=false', ['eip155:1']],
      ['from=2026-04-01T00:00:00Z', ['eip155:1']],
      ['to=2026-04-01T00:00:00Z', ['eip155:8453']],
      ['network=solana', []],
      ['', ['eip155:1', 'eip155:8453']],
    ])('?%s gives only what fits', async (query, networks) => {
      expect((await list(`?${query}`)).data.map(({ network }) => network)).toEqual(networks);
    });

    it.each([
      ['network=bitcoin', 'network'],
      ['asset=DOGE', 'asset'],
      ['livemode=1', 'livemode'],
      ['from=last%20week', 'from'],
      ['format=xml', 'format'],
      ['limit=1000', 'limit'],
      ['status=paid', 'status'],
    ])('?%s is refused', async (query, param) => {
      expect(await refusalOf(merchant.owner.get(`/v2/forwards?${query}`), 400)).toMatchObject({
        code: 'invalid_request',
        param,
      });
    });
  });

  it('adds up two sweeps of one payment in one transaction', async () => {
    const payment = await insert();
    await sweepTogether([
      [payment, { amount: '99', feeAmount: '1' }],
      [payment, { amount: '198', feeAmount: '2' }],
    ]);

    const { data } = await list();

    expect(data).toMatchObject([
      { net_amount: '297', payments: [{ merchant_amount: '297', fee_amount: '3' }] },
    ]);
    expect(data[0]?.payments).toHaveLength(1);
  });

  describe('for different callers', () => {
    it('holds nothing of another merchant, not even of a transaction they share', async () => {
      const other = await api.openMerchant();
      const own = await insert();
      const foreign = await insertPayment(api.dataSource, { merchantId: other.id });
      const nobodys = await insertPayment(api.dataSource);
      await sweepTogether([
        [own, { amount: '10', feeAmount: '1' }],
        [foreign, { amount: '20', feeAmount: '2' }],
        [nobodys, { amount: '40', feeAmount: '4' }],
      ]);

      const { data } = await list();
      expect(data).toMatchObject([{ net_amount: '10', fee_amount: '1' }]);
      expect(data[0]?.payments.map(({ id }) => id)).toEqual([encodeId(own.idBytes)]);

      const { data: others } = await list('', other.owner);
      expect(others).toMatchObject([{ net_amount: '20', fee_amount: '2' }]);
    });

    it('is what the mode of a key allows', async () => {
      const live = await insert();
      const test = await insert({
        network: SEPOLIA,
        asset: `${SEPOLIA}/slip44:60`,
        destinationCaip10: `${SEPOLIA}:${WALLET_A}`,
        livemode: false,
      });
      await sweepTogether([[live, { amount: '10' }]]);
      await sweepTogether([[test, { amount: '20' }]]);

      const amountsFor = async (caller: Caller): Promise<string[]> =>
        (await list('', caller)).data.map(({ net_amount: net }) => net).toSorted();
      expect(await amountsFor(merchant.liveKey)).toEqual(['10']);
      expect(await amountsFor(merchant.testKey)).toEqual(['20']);
      expect(await amountsFor(merchant.owner)).toEqual(['10', '20']);
      expect(
        await refusalOf(merchant.liveKey.get('/v2/forwards?livemode=false'), 403),
      ).toMatchObject({ code: 'forbidden', details: { reason: 'key_mode_mismatch' } });
    });

    it('shows a key only the payments of its mode, even of a transaction with both', async () => {
      const asset = `${SEPOLIA}/slip44:60`;
      const live = await insert({ destinationCaip10: `eip155:8453:${WALLET_A}` });
      const test = await insert({
        network: SEPOLIA,
        asset,
        destinationCaip10: `${SEPOLIA}:${WALLET_A}`,
        livemode: false,
      });
      await sweepTogether([
        [live, { network: SEPOLIA, asset, amount: '10' }],
        [test, { amount: '20' }],
      ]);

      const { data } = await list();
      expect(data.map(({ net_amount: net, payments }) => [net, payments.length])).toEqual([
        ['30', 2],
      ]);
      expect((await list('', merchant.liveKey)).data).toMatchObject([{ net_amount: '10' }]);
      expect((await list('', merchant.testKey)).data).toMatchObject([{ net_amount: '20' }]);
    });
  });

  describe('as CSV', () => {
    const download = async () => {
      const { status, text, headers } = await merchant.owner.get(
        '/v2/forwards?format=csv&from=2026-01-01T00:00:00Z&to=2027-01-01T00:00:00Z',
      );
      expect(status, text).toBe(200);
      const [header, ...lines] = text.trimEnd().split('\n');
      return { header, lines, headers };
    };

    it('is a file with one line for each forward', async () => {
      const [first, second] = [await insert(), await insert()];
      const txHash = await sweepTogether([[first], [second]]);

      const { header, lines, headers } = await download();

      expect(headers['content-type']).toBe('text/csv; charset=utf-8');
      expect(headers['content-disposition']).toBe(
        'attachment; filename="zkpay-forwards_2026-01-01_2027-01-01.csv"',
      );
      expect(header).toBe(
        'network,tx_hash,asset,destination,swept_by,block_time,gross_amount,fee_amount,net_amount,payment_ids,payment_refs',
      );
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`eip155:8453,${txHash},${SHOWN_USDC},eip155:8453:0x1111`);
      expect(lines[0]).toContain(',2026-01-01T00:00:00Z,200,2,198,');
    });

    it('holds the whole range, however long', async () => {
      const payment = await insert();
      const sweeps = Array.from({ length: 230 }, (_, index) =>
        sweepOf(payment, { source: `log:${String(index)}`, blockTime: new Date(1_770_000_000_000 + index) }),
      );
      await recordTransfers(api.dataSource, payment, ...sweeps);

      const { lines } = await download();

      expect(lines).toHaveLength(230);
      expect(new Set(lines.map((line) => line.split(',')[1])).size).toBe(230);
    });

    it('is only the header when there is nothing', async () => {
      expect((await download()).lines).toEqual([]);
    });

    it.each(['limit=10', 'cursor=abc'])('does not come in pages, so %s is refused', async (query) => {
      const refusal = await refusalOf(
        merchant.owner.get(`/v2/forwards?format=csv&${query}`),
        400,
      );
      expect(refusal).toMatchObject({ code: 'invalid_request', param: query.split('=')[0] });
    });
  });

  it('counts USDC and the native coin of one transaction apart', async () => {
    const payment = await insert();
    await sweepTogether([
      [payment, { asset: USDC, amount: '5' }],
      [payment, { asset: ETH, amount: '7' }],
    ]);

    expect((await list()).data.map(({ net_amount: net }) => net).toSorted()).toEqual(['5', '7']);
  });
});
