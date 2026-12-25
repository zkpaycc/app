import { applyTransitions, type PaymentEntity } from '@app/db';
import { encodeId } from '@zkpay/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  startApi,
  type Caller,
  type TestApi,
  type TestMerchant,
  type TestSession,
} from '../../../../test/api.js';
import { insertPayment, recordTransfers, sweepOf } from '../../../../test/payments.js';

const WALLET = '0x52908400098527886E0F7030069857D2E4169EE7';
const TOLERANCE_BPS = 737;
const KEY_NAME = 'Till at the door';

describe('what an account can read', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let staff: TestSession;
  let other: TestMerchant;
  let payment: PaymentEntity;

  beforeAll(async () => {
    api = await startApi();
    merchant = await api.openMerchant([WALLET]);
    staff = await api.addStaff(merchant);
    other = await api.openMerchant();
    await merchant.owner.patch('/v2/merchant/settings', { tolerance_bps: TOLERANCE_BPS });
    payment = await insertPayment(api.dataSource, { merchantId: merchant.id });
    await recordTransfers(api.dataSource, payment, sweepOf(payment));
    await api.dataSource.transaction((manager) => applyTransitions(manager, [payment.digest]));
    await api.dataSource.query('UPDATE api_keys SET name = $2 WHERE merchant_id = $1', [
      merchant.id,
      KEY_NAME,
    ]);
  });

  afterAll(async () => {
    await api.close();
  });

  const namesIn = async (caller: Caller, path: string): Promise<string[]> => {
    const { status, text } = await caller.get(path);
    expect(status).toBe(200);
    const names = {
      account: merchant.id,
      owner: merchant.owner.account.address,
      staff: staff.account.address,
      wallet: WALLET,
      payment: encodeId(payment.idBytes),
      tolerance: `"tolerance_bps":${String(TOLERANCE_BPS)}`,
      key: KEY_NAME,
    };
    return Object.entries(names).flatMap(([name, value]) =>
      text.toLowerCase().includes(value.toLowerCase()) ? [name] : [],
    );
  };

  it.each([
    '/v2/payments',
    '/v2/forwards',
    '/v2/forwards?format=csv',
    '/v2/exports',
    '/v2/exports?format=json',
    '/v2/merchants/me',
    '/v2/merchant/settings',
    '/v2/destinations',
    '/v2/destinations/changes',
    '/v2/api-keys',
    '/v2/merchants/me/wallets',
  ])('at %s is its own, and nothing of another merchant', async (path) => {
    expect(await namesIn(merchant.owner, path)).not.toEqual([]);
    expect(await namesIn(other.owner, path)).toEqual([]);
  });
});
