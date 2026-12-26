import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../../test/payments.js';
import { DestinationEntity, MerchantEntity } from '../entities/index.js';
import {
  activateOwnerDestination,
  createOwnerScope,
  replaceOwnerDestination,
  retireOwnerDestination,
  type OwnerScope,
} from './index.js';

describe('the destinations of a merchant', () => {
  let dataSource: DataSource;
  let owner: OwnerScope;
  let stranger: OwnerScope;
  let id: string;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    const merchants = await dataSource.getRepository(MerchantEntity).save([{}, {}]);
    const [first, second] = merchants.map(({ id: merchantId }) =>
      createOwnerScope({ merchantId, role: 'owner', via: 'session' }),
    );
    if (first === undefined || second === undefined) throw new Error('Two merchants expected');
    [owner, stranger] = [first, second];
    const added = await activateOwnerDestination(dataSource.manager, owner, {
      family: 'eip155',
      destination: Buffer.alloc(20, 1),
      caip10: `eip155:1:0x${'01'.repeat(20)}`,
      ownerSignature: '0x',
    });
    id = added?.id ?? '';
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it.each([
    ['replaced', replaceOwnerDestination],
    ['retired', retireOwnerDestination],
  ])('cannot be %s by another merchant', async (_change, stopUsing) => {
    expect(await stopUsing(dataSource.manager, stranger, id)).toBeNull();

    const kept = await dataSource.getRepository(DestinationEntity).findOneByOrFail({ id });
    expect(kept.status).toBe('active');
  });
});
