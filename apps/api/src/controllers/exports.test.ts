import type { PaymentEntity } from '@app/db';
import { encodeId } from '@zkpay/core';
import type { Response } from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  refusalOf,
  startApi,
  type Caller,
  type TestApi,
  type TestMerchant,
} from '../../../../test/api.js';
import {
  ETH,
  arrivalAt,
  insertPayment,
  recordTransfers,
  sweepOf,
} from '../../../../test/payments.js';

const SHOWN_USDC = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const HEADER =
  'id,ref,network,asset,amount,received_confirmed,status,settlement_status,livemode,reference_id,resolution,refund_tx_hash,created_at,digest,kind,asset_symbol,asset_decimals,payer_tx_hashes,forward_tx_hashes,merchant_amount,fee_amount,paid_at,forwarded_at';

describe('GET /v2/exports', () => {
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

  const download = async (query = '', caller: Caller = merchant.owner): Promise<Response> => {
    const file = await caller.get(`/v2/exports?${query}`);
    expect(file.status, file.text).toBe(200);
    return file;
  };

  const rowsOf = ({ text }: Response): Record<string, string>[] => {
    const [names = '', ...lines] = text.trimEnd().split('\n');
    return lines.map((line) => {
      const cells = line.split(',');
      return Object.fromEntries(names.split(',').map((name, index) => [name, cells[index] ?? '']));
    });
  };

  const exportRows = async (query?: string, caller?: Caller) =>
    rowsOf(await download(query, caller));

  it('is a CSV file unless the caller asks for JSON', async () => {
    const file = await download();

    expect(file.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(file.headers['content-disposition']).toMatch(
      /^attachment; filename="zkpay-payments_\d{4}-\d\d-\d\d_\d{4}-\d\d-\d\d\.csv"$/,
    );
    expect(file.text).toBe(`${HEADER}\n`);
  });

  it('tells the whole story of a payment', async () => {
    const payment = await insert({ referenceId: 'ORD-1' });
    const arrival = arrivalAt(payment, { blockTime: new Date('2026-01-02T00:00:00Z') });
    const [first, second] = [
      sweepOf(payment, {
        amount: '59',
        feeAmount: '1',
        blockTime: new Date('2026-01-02T00:01:00Z'),
      }),
      sweepOf(payment, {
        amount: '38',
        feeAmount: '2',
        blockTime: new Date('2026-01-02T00:02:00Z'),
      }),
    ];
    await recordTransfers(api.dataSource, payment, arrival, first, second);

    expect(await exportRows()).toEqual([
      {
        id: encodeId(payment.idBytes),
        ref: `${payment.ref.slice(0, 5)}-${payment.ref.slice(5)}`,
        network: 'eip155:8453',
        asset: SHOWN_USDC,
        amount: '100',
        received_confirmed: '100',
        status: 'paid',
        settlement_status: 'forwarded',
        livemode: 'true',
        reference_id: 'ORD-1',
        resolution: '',
        refund_tx_hash: '',
        created_at: payment.createdAt.toISOString().replace(/\.\d+Z$/, 'Z'),
        digest: payment.digest.toString('hex'),
        kind: 'single',
        asset_symbol: 'USDC',
        asset_decimals: '6',
        payer_tx_hashes: arrival.txHash,
        forward_tx_hashes: `${first.txHash ?? ''};${second.txHash ?? ''}`,
        merchant_amount: '97',
        fee_amount: '3',
        paid_at: '2026-01-02T00:00:00Z',
        forwarded_at: '2026-01-02T00:02:00Z',
      },
    ]);
  });

  it('leaves what has not happened yet empty', async () => {
    const payment = await insert({ asset: `${ETH.split('/')[0] ?? ''}/erc20:0x${'ab'.repeat(20)}` });
    await recordTransfers(api.dataSource, payment, arrivalAt(payment, { status: 'detected' }));

    expect(await exportRows()).toMatchObject([
      {
        received_confirmed: '0',
        asset_symbol: '',
        asset_decimals: '',
        payer_tx_hashes: '',
        forward_tx_hashes: '',
        merchant_amount: '0',
        fee_amount: '0',
        paid_at: '',
        forwarded_at: '',
      },
    ]);
  });

  it('adds up every forward of the asset of the payment, and no other asset', async () => {
    const payment = await insert({ kind: 'reusable', amount: null });
    await recordTransfers(
      api.dataSource,
      payment,
      ...Array.from({ length: 30 }, () => sweepOf(payment, { amount: '9', feeAmount: '1' })),
      sweepOf(payment, { asset: ETH, amount: '1000', feeAmount: '1000' }),
    );

    expect(await exportRows()).toMatchObject([{ merchant_amount: '270', fee_amount: '30' }]);
  });

  it('holds every payment once, however many there are', async () => {
    const inserted: string[] = [];
    for (let count = 0; count < 620; count += 1) {
      const { idBytes } = await insert();
      inserted.push(encodeId(idBytes));
    }

    const rows = await exportRows();

    expect(rows.map(({ id }) => id).toSorted()).toEqual(inserted.toSorted());
  });

  it('shows a reference that looks like a formula as text', async () => {
    await insert({ referenceId: '=HYPERLINK("https://evil.example")' });

    expect((await download()).text).toContain(`,"'=HYPERLINK(""https://evil.example"")",`);
  });

  it('has the same payments as JSON, with what was forwarded', async () => {
    const payment = await insert();
    await recordTransfers(api.dataSource, payment, arrivalAt(payment), sweepOf(payment));

    const { text, headers } = await download('format=json');

    expect(headers['content-type']).toMatch('application/json');
    expect(JSON.parse(text)).toMatchObject({
      data: [
        {
          id: encodeId(payment.idBytes),
          status: 'paid',
          owner: { reference_id: null },
          merchant_amount: '99',
          fee_amount: '1',
          paid_at: '2026-01-01T00:00:00Z',
          forwarded_at: '2026-01-01T00:00:00Z',
        },
      ],
    });
  });

  describe('of a certain time', () => {
    const createdAt = async (time: string): Promise<string> => {
      const { idBytes } = await insert({ createdAt: new Date(time) });
      return encodeId(idBytes);
    };

    it('starts with `from` and ends before `to`', async () => {
      await createdAt('2025-02-28T23:59:59Z');
      const first = await createdAt('2025-03-01T00:00:00Z');
      const last = await createdAt('2025-03-31T23:59:59Z');
      await createdAt('2025-04-01T00:00:00Z');

      const file = await download('from=2025-03-01T00:00:00Z&to=2025-04-01T00:00:00Z');

      expect(rowsOf(file).map(({ id }) => id)).toEqual([last, first]);
      expect(file.headers['content-disposition']).toContain('_2025-03-01_2025-04-01.csv');
    });

    it('covers the last 366 days when the caller names none', async () => {
      const daysAgo = (days: number): string =>
        new Date(Date.now() - days * 86_400_000).toISOString();
      await createdAt(daysAgo(367));
      const oldest = await createdAt(daysAgo(365));

      expect((await exportRows()).map(({ id }) => id)).toEqual([oldest]);
    });

    it('is refused for more than 366 days', async () => {
      const query = 'from=2025-01-01T00:00:00Z&to=2026-01-03T00:00:00Z';
      expect(await refusalOf(merchant.owner.get(`/v2/exports?${query}`), 400)).toMatchObject({
        code: 'invalid_request',
        param: 'from',
      });
    });
  });

  it.each([
    ['from=yesterday', 'from'],
    ['to=2026-13-01', 'to'],
    ['format=pdf', 'format'],
    ['livemode=yes', 'livemode'],
    ['limit=10', 'limit'],
  ])('refuses ?%s and names %s', async (query, param) => {
    expect(await refusalOf(merchant.owner.get(`/v2/exports?${query}`), 400)).toMatchObject({
      code: 'invalid_request',
      param,
    });
  });

  it('comes ten times a minute at most, together with files of forwards', async () => {
    const forwards = '/v2/forwards?format=csv';
    for (let i = 0; i < 5; i += 1) {
      await download();
      expect((await merchant.owner.get(forwards)).status).toBe(200);
    }

    for (const path of ['/v2/exports', forwards]) {
      expect(await refusalOf(merchant.owner.get(path), 429)).toMatchObject({ code: 'rate_limited' });
    }
    expect((await merchant.owner.get('/v2/forwards')).status).toBe(200);
    await download('', (await api.openMerchant()).owner);
  });

  it('holds only what the caller may read', async () => {
    const live = await insert();
    const test = await insert({ livemode: false });
    await insertPayment(api.dataSource, { merchantId: (await api.openMerchant()).id });
    await insertPayment(api.dataSource);

    const idsFor = async (query: string, caller?: Caller) =>
      (await exportRows(query, caller)).map(({ digest }) => digest).toSorted();
    const [liveOnly, testOnly] = [live, test].map(({ digest }) => [digest.toString('hex')]);

    expect(await idsFor('', merchant.liveKey)).toEqual(liveOnly);
    expect(await idsFor('', merchant.testKey)).toEqual(testOnly);
    expect(await idsFor('livemode=true')).toEqual(liveOnly);
    expect(await idsFor('livemode=false')).toEqual(testOnly);
    expect(await idsFor('')).toHaveLength(2);
    expect(
      await refusalOf(merchant.testKey.get('/v2/exports?livemode=true'), 403),
    ).toMatchObject({ code: 'forbidden', details: { reason: 'key_mode_mismatch' } });
  });
});
