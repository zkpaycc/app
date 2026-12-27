import { randomBytes } from 'node:crypto';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { formatSuiAddress } from '@zkpay/sdk/sui';
import { describe, expect, it } from 'vitest';
import { buildSweep } from './sui-transaction.js';

const randomAddress = (): string => formatSuiAddress(randomBytes(32));
const sharedObject = () => ({ objectId: randomAddress(), initialSharedVersion: '1' });

describe('buildSweep', () => {
  it('can be mined in the epoch it is built in and in the next, the longest the chain allows', async () => {
    const bytes = await buildSweep(
      {
        digest: randomBytes(32),
        asset: 'sui:testnet/slip44:784',
        threshold: 2n,
        idBytes: randomBytes(32),
        depositAddress: randomAddress(),
        destination: randomBytes(32),
        attempts: 0,
        lastError: null,
        maxBatchSize: null,
      },
      [],
      5_000_000n,
      {
        contract: {
          packageId: randomAddress(),
          registry: sharedObject(),
          freezeList: sharedObject(),
          accumulatorRoot: sharedObject(),
        },
        chain: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
        epoch: 7n,
        gasPrice: 1_000n,
        wallet: randomAddress(),
        gasCoins: [],
      },
    );

    expect(TransactionDataBuilder.fromBytes(bytes).expiration).toMatchObject({
      ValidDuring: { minEpoch: '7', maxEpoch: '8' },
    });
  });
});
