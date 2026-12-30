import { randomBytes } from 'node:crypto';
import { TransferEntity, type PaymentEntity } from '@app/db';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { bodyOf, refusalOf, startApi, type TestApi } from '../../../../test/api.js';
import {
  ETH,
  NETWORK,
  arrivalAt,
  insertPayment,
  recordTransfers,
  sweepOf,
} from '../../../../test/payments.js';

interface Lookup {
  readonly data: readonly Record<string, unknown>[];
}

const SHOWN_USDC = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

describe('GET /v2/transfers', () => {
  let api: TestApi;
  let payment: PaymentEntity;
  let txHash: string;

  beforeAll(async () => {
    api = await startApi();
  });

  beforeEach(async () => {
    const merchant = await api.openMerchant();
    payment = await insertPayment(api.dataSource, {
      merchantId: merchant.id,
      metadata: { table: '4' },
    });
    txHash = `0x${randomBytes(32).toString('hex')}`;
    await recordTransfers(api.dataSource, payment, arrivalAt(payment, { txHash }));
  });

  afterAll(async () => {
    await api.close();
  });

  const lookUp = (network: string, hash: string) =>
    api.anonymous.get(`/v2/transfers?network=${network}&tx_hash=${hash}`);

  const find = async (network: string, hash = txHash) =>
    (await bodyOf<Lookup>(lookUp(network, hash), 200)).data;

  it('tells a payer which payment their transaction reached, without its id', async () => {
    expect(await find(NETWORK)).toEqual([
      {
        network: NETWORK,
        tx_hash: txHash,
        source: 'log:0',
        asset: SHOWN_USDC,
        amount: '100',
        status: 'confirmed',
        payment: {
          ref: `${payment.ref.slice(0, 5)}-${payment.ref.slice(5)}`,
          status: 'paid',
          network: NETWORK,
        },
      },
    ]);
  });

  it.each(['base', 'eip155:8453'])('takes the network as %s', async (network) => {
    expect(await find(network)).toHaveLength(1);
  });

  it('takes the hash in any case', async () => {
    expect(await find('base', txHash.toUpperCase().replace('0X', '0x'))).toHaveLength(1);
  });

  it('shows a transfer that reached no payment', async () => {
    const lost = arrivalAt(payment, {
      txHash,
      source: 'log:7',
      asset: ETH,
      digest: null,
      match: 'unknown_asset',
    });
    await api.dataSource.getRepository(TransferEntity).insert({ ...lost });

    const found = await find('base');

    expect(found.map(({ source, payment: reached }) => [source, reached !== null])).toEqual([
      ['log:0', true],
      ['log:7', false],
    ]);
  });

  it.each([
    ['a hash that nobody used', () => find('base', `0x${'12'.repeat(32)}`)],
    ['the same hash on another network', () => find('ethereum')],
    [
      'the transaction of a forward',
      async () => {
        const sweep = sweepOf(payment);
        await recordTransfers(api.dataSource, payment, sweep);
        return find('base', sweep.txHash);
      },
    ],
  ])('finds nothing for %s', async (_what, search) => {
    expect(await search()).toEqual([]);
  });

  it.each([
    ['', 'network'],
    ['network=base', 'tx_hash'],
    ['network=base&tx_hash=', 'tx_hash'],
    [`network=base&tx_hash=${'x'.repeat(201)}`, 'tx_hash'],
    ['tx_hash=0x12', 'network'],
    ['network=bitcoin&tx_hash=0x12', 'network'],
    ['network=base&tx_hash=0x12&hash=0x12', 'hash'],
  ])('refuses ?%s and names %s', async (query, param) => {
    expect(await refusalOf(api.anonymous.get(`/v2/transfers?${query}`), 400)).toMatchObject({
      code: 'invalid_request',
      param,
    });
  });
});
