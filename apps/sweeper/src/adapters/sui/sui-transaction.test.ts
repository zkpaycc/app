import { randomBytes } from 'node:crypto';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { formatSuiAddress } from '@zkpay/sdk/sui';
import { describe, expect, it } from 'vitest';
import type { TransferItem } from '../../core/adapter.js';
import { buildSweep, buildSweepBatch } from './sui-transaction.js';

const randomAddress = (): string => formatSuiAddress(randomBytes(32));
const sharedObject = () => ({ objectId: randomAddress(), initialSharedVersion: '1' });

function makeBalance(): TransferItem {
  return {
    digest: randomBytes(32),
    asset: 'sui:testnet/slip44:784',
    threshold: 2n,
    idBytes: randomBytes(32),
    depositAddress: randomAddress(),
    destination: randomBytes(32),
    attempts: 0,
    lastError: null,
    maxBatchSize: null,
  };
}

function makeTerms(gasCoins: readonly { objectId: string; version: string; digest: string; balance: bigint }[] = []) {
  return {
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
    gasCoins: [...gasCoins],
  };
}

function makeCoin() {
  return {
    objectId: randomAddress(),
    version: '1',
    digest: '11111111111111111111111111111111',
    balance: 1_000_000n,
  };
}

describe('buildSweep', () => {
  it('can be mined in the epoch it is built in and in the next, the longest the chain allows', async () => {
    const bytes = await buildSweep(makeBalance(), [], 5_000_000n, makeTerms());

    expect(TransactionDataBuilder.fromBytes(bytes).expiration).toMatchObject({
      ValidDuring: { minEpoch: '7', maxEpoch: '8' },
    });
  });

  it('omits sweep_balance when includeBalance is false', async () => {
    const bytes = await buildSweep(makeBalance(), [makeCoin()], 5_000_000n, makeTerms(), false);
    const { commands } = TransactionDataBuilder.fromBytes(bytes);

    expect(commands.map((c) => c.$kind)).toEqual(['MakeMoveVec', 'MoveCall']);
    expect(commands[1]?.MoveCall?.function).toBe('sweep_coins');
  });

  it('batches multiple sweeps and consolidates gas once in one PTB', async () => {
    const bytes = await buildSweepBatch(
      [
        { balance: makeBalance(), coins: [makeCoin()], includeBalance: false },
        { balance: makeBalance(), coins: [], includeBalance: true },
        { balance: makeBalance(), coins: [makeCoin()], includeBalance: true },
      ],
      10_000_000n,
      makeTerms([makeCoin()]),
    );
    const { commands } = TransactionDataBuilder.fromBytes(bytes);
    const calls = commands.flatMap((c) => (c.MoveCall ? [c.MoveCall.function] : []));

    expect(calls).toEqual([
      'sweep_coins',
      'sweep_balance',
      'sweep_coins',
      'sweep_balance',
      'send_funds',
    ]);
  });
});
