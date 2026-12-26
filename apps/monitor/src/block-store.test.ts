import { createHash } from 'node:crypto';
import { RegistryProvider } from '@app/chain';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { insertPayment } from '../../../test/payments.js';
import { openEmptyDatabase } from '../../../test/stores.js';
import { BlockStore } from './block-store.js';
import { SuiRecordReader } from './families/sui-records.js';
import { WatchedPayments } from './watched-payments.js';

const SUI = 'sui:testnet';

describe('BlockStore.save', () => {
  const registry = new RegistryProvider().client;
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it('stores a coin whose type is longer than an index entry can be, and the payment beside it', async () => {
    const deposit = `0x${'11'.repeat(32)}`;
    await insertPayment(dataSource, {
      family: 'sui',
      network: SUI,
      asset: `${SUI}/slip44:784`,
      watchAddress: deposit,
    });
    const argument = (_: unknown, index: number): string => {
      const noise = createHash('sha512').update(String(index)).digest('hex');
      return `0x${noise.slice(0, 64)}::coin::T${noise.slice(1)}`;
    };
    const longType = `0x2::pool::LP<${Array.from({ length: 32 }, argument).join(', ')}>`;
    const payments = new WatchedPayments({ family: 'sui', network: SUI, dataSource, registry });
    const gain = (coinType: string) => ({ address: deposit, coinType, amount: 100n });

    const block = await new SuiRecordReader(SUI, registry).read(
      {
        sequenceNumber: 8n,
        digest: 'digest-8',
        previousDigest: 'digest-7',
        time: new Date(),
        successful: [
          {
            digest: 'tx',
            sender: `0x${'22'.repeat(32)}`,
            balanceChanges: [gain(longType), gain('0x2::sui::SUI')],
            events: [],
          },
        ],
        denied: [],
      },
      payments,
    );
    await new BlockStore({ network: SUI, dataSource, registry }).save(block);

    expect(await dataSource.query('SELECT match FROM transfers ORDER BY match')).toEqual([
      { match: 'expected' },
      { match: 'unknown_asset' },
    ]);
  });
});
