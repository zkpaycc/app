import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../../test/stores.js';
import {
  ApiKeyEntity,
  MerchantActionEntity,
  MerchantEntity,
  MerchantWalletEntity,
} from '../entities/index.js';
import { findApiKeyByPrefix, findWalletMember } from './index.js';

const WALLET = { family: 'eip155', address: `0x${'01'.repeat(20)}` };
const PREFIX = '12345678';

describe('the wallet and the API key of a merchant', () => {
  let dataSource: DataSource;
  let merchantId: string;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE merchants CASCADE');
    ({ id: merchantId } = await dataSource
      .getRepository(MerchantEntity)
      .save({ displayName: 'Creds Ltd' }));
    const action = await dataSource.getRepository(MerchantActionEntity).save({
      merchantId,
      account: `eip155:1:${WALLET.address}`,
      action: 'api_key.create',
      params: {},
      origin: 'https://dashboard.example.com',
      signedText: 'test',
      signature: '0x',
    });
    await dataSource
      .getRepository(MerchantWalletEntity)
      .insert({ ...WALLET, merchantId, role: 'owner' });
    await dataSource.getRepository(ApiKeyEntity).insert({
      merchantId,
      prefix: PREFIX,
      secretHash: Buffer.alloc(32),
      scopes: ['payments:read'],
      testMode: true,
      createdActionId: action.id,
    });
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const findBoth = () =>
    Promise.all([
      findWalletMember(dataSource.manager, WALLET),
      findApiKeyByPrefix(dataSource.manager, PREFIX),
    ]);

  it('lead to the merchant', async () => {
    expect(await findBoth()).toMatchObject([{ merchantId }, { merchantId }]);
  });

  it('lead nowhere while the merchant is suspended', async () => {
    await dataSource.getRepository(MerchantEntity).update(merchantId, { status: 'suspended' });

    expect(await findBoth()).toEqual([null, null]);
  });
});
