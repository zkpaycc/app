import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { openEmptyDatabase } from '../../../../test/stores.js';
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
  });

  beforeEach(async () => {
    await dataSource.getRepository(DestinationEntity).deleteAll();
    const added = await activateOwnerDestination(dataSource.manager, owner, {
      family: 'eip155',
      network: 'eip155:8453',
      livemode: true,
      destination: Buffer.alloc(20, 1),
      caip10: `eip155:8453:0x${'01'.repeat(20)}`,
      ownerSignature: '0x',
    });
    id = added?.id ?? '';
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  const readStatus = async (): Promise<string> => {
    const { status } = await dataSource.getRepository(DestinationEntity).findOneByOrFail({ id });
    return status;
  };

  it.each([
    ['replaced', replaceOwnerDestination],
    ['retired', retireOwnerDestination],
  ])('cannot be %s by another merchant', async (_change, stopUsing) => {
    expect(await stopUsing(dataSource.manager, stranger, id)).toBeNull();
    expect(await readStatus()).toBe('active');
  });

  it('stay retired when another request replaces them', async () => {
    await retireOwnerDestination(dataSource.manager, owner, id);

    expect(await replaceOwnerDestination(dataSource.manager, owner, id)).toBeNull();
    expect(await readStatus()).toBe('retired');
  });
});
