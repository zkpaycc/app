import { randomBytes } from 'node:crypto';
import type { RpcProviderPool } from '@app/chain';
import { createLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { SuiClientTypes } from '@mysten/sui/client';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress } from '@zkpay/sdk/sui';
import { describe, expect, it, vi } from 'vitest';
import type { TransferItem } from '../../core/adapter.js';
import { COIN_CONFLICT_REASON, SuiSweepAdapter } from './sui-adapter.js';
import { SuiChain, type Execution } from './sui-chain.js';
import type { Coin } from './sui-package.js';

const WALLET = formatSuiAddress(randomBytes(32));
const DEPOSIT = formatSuiAddress(randomBytes(32));
const DEST = randomBytes(32);
const DIGEST = randomBytes(32);
const ID_BYTES = randomBytes(32);
const REGISTRY_ID = formatSuiAddress(randomBytes(32));
const PACKAGE_ID = formatSuiAddress(randomBytes(32));
const VALID_DIGEST = '11111111111111111111111111111111';

function makeBalance(lastError: string | null = null): TransferItem {
  return {
    digest: DIGEST,
    asset: 'sui:testnet/slip44:784',
    threshold: 2n,
    idBytes: ID_BYTES,
    depositAddress: DEPOSIT,
    destination: DEST,
    attempts: 0,
    lastError,
    maxBatchSize: null,
  };
}

function makeCoin(objectId: string, balance: bigint, version = '1'): Coin {
  return { objectId, version, digest: VALID_DIGEST, balance };
}

function makeExecution(overrides: Partial<Execution> = {}): Execution {
  return {
    error: null,
    isReceiveAbort: false,
    gasUsed: 1_000_000n,
    rebate: 100_000n,
    events: [],
    ...overrides,
  };
}

function makeAdapter(): SuiSweepAdapter {
  const base = getSnapshot();
  const snapshot = {
    ...base,
    schemeDeployments: base.schemeDeployments.map((d) =>
      d.caip2 === 'sui:testnet' ? { ...d, anchor: REGISTRY_ID, packageId: PACKAGE_ID } : d,
    ),
  };
  return new SuiSweepAdapter({
    network: 'sui:testnet',
    pool: { read: vi.fn(), broadcast: vi.fn() } as unknown as RpcProviderPool,
    registry: createRegistryClient(snapshot),
    signing: {
      getAddress: vi.fn().mockResolvedValue(WALLET),
      signSweep: vi.fn(),
    } as unknown as SigningService,
    logger: createLogger('test', { sink: () => undefined }),
  });
}

describe('SuiChain.listCoins', () => {
  it('paginates, filters out non-AddressOwner party coins, sorts descending, and slices to limit', async () => {
    const pages: SuiClientTypes.ListCoinsResponse[] = [
      {
        hasNextPage: true,
        cursor: 'page-2',
        objects: [
          {
            objectId: formatSuiAddress(randomBytes(32)),
            version: '1',
            digest: VALID_DIGEST,
            type: `0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>`,
            balance: '9000',
            owner: {
              $kind: 'ConsensusAddressOwner',
              ConsensusAddressOwner: { owner: DEPOSIT, startVersion: '1' },
            },
          },
          {
            objectId: '0xsmall',
            version: '2',
            digest: VALID_DIGEST,
            type: `0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>`,
            balance: '100',
            owner: { $kind: 'AddressOwner', AddressOwner: DEPOSIT },
          },
        ],
      },
      {
        hasNextPage: false,
        cursor: null,
        objects: [
          {
            objectId: '0xlarge',
            version: '3',
            digest: VALID_DIGEST,
            type: `0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>`,
            balance: '5000',
            owner: { $kind: 'AddressOwner', AddressOwner: DEPOSIT },
          },
          {
            objectId: '0xmedium',
            version: '4',
            digest: VALID_DIGEST,
            type: `0x2::coin::Coin<${SUI_NATIVE_COIN_TYPE}>`,
            balance: '2000',
            owner: { $kind: 'AddressOwner', AddressOwner: DEPOSIT },
          },
        ],
      },
    ];
    let callIndex = 0;
    const listCoinsMock = vi.fn().mockImplementation(() => Promise.resolve(pages[callIndex++]));
    const fakePool = {
      read: (_op: string, _opts: unknown, fn: (p: unknown, signal: AbortSignal) => Promise<unknown>) =>
        fn({ core: { listCoins: listCoinsMock } }, new AbortController().signal),
    } as unknown as RpcProviderPool;

    const chain = new SuiChain(fakePool, { packageId: PACKAGE_ID, registryId: REGISTRY_ID });
    vi.spyOn(
      (chain as unknown as {
        nodes: {
          read: (
            op: string,
            fn: (client: unknown, signal: AbortSignal) => Promise<unknown>,
          ) => Promise<unknown>;
        };
      }).nodes,
      'read',
    ).mockImplementation((_op, fn) =>
      fn({ core: { listCoins: listCoinsMock } }, new AbortController().signal),
    );

    const coins = await chain.listCoins(DEPOSIT, SUI_NATIVE_COIN_TYPE, 2);

    expect(listCoinsMock).toHaveBeenCalledTimes(2);
    expect(coins.map(({ objectId, balance }) => ({ objectId, balance }))).toEqual([
      { objectId: '0xlarge', balance: 5_000n },
      { objectId: '0xmedium', balance: 2_000n },
    ]);
  });
});

describe('SuiSweepAdapter', () => {
  const shared = () => ({ objectId: formatSuiAddress(randomBytes(32)), initialSharedVersion: '1' });

  function stubChain(adapter: SuiSweepAdapter) {
    const chain = (adapter as unknown as { chain: SuiChain }).chain;
    vi.spyOn(chain, 'readDeployment').mockResolvedValue({
      chain: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
      contract: {
        packageId: PACKAGE_ID,
        registry: shared(),
        freezeList: shared(),
        accumulatorRoot: shared(),
      },
    });
    vi.spyOn(chain, 'readEpoch').mockResolvedValue({ epoch: 1n, gasPrice: 1_000n });
    return chain;
  }

  it('keeps using address balance when raw coinBalance exceeds address balance due to a party coin', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({
      coins: 6_000_000_000n,
      balance: 5_000_000_000n,
    });
    const listCoins = vi.spyOn(chain, 'listCoins').mockResolvedValue([]);

    const state = await adapter.getAccountState(WALLET, 0n, 0);

    expect(listCoins).toHaveBeenCalledWith(WALLET, SUI_NATIVE_COIN_TYPE, 256);
    expect(state.holdsConsolidation).toBeUndefined();
    expect(state.terms.gasCoins).toEqual([]);
    expect(state.spendableNative).toBe(5_000_000_000n);
  });

  it('retries with only the largest coin after receive abort and skips if it aborts again', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    vi.spyOn(chain, 'readAddressBalance').mockResolvedValue(0n);
    const largest = makeCoin(formatSuiAddress(randomBytes(32)), 100_000n);
    const dust = makeCoin(formatSuiAddress(randomBytes(32)), 1n);
    const listCoins = vi
      .spyOn(chain, 'listCoins')
      .mockResolvedValueOnce([largest, dust])
      .mockResolvedValueOnce([largest]);
    const simulate = vi
      .spyOn(chain, 'simulate')
      .mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(3)', isReceiveAbort: true }))
      .mockResolvedValueOnce(makeExecution());

    const context = await adapter.getAccountState(WALLET, 0n, 0);
    const outcome = await adapter.simulate(makeBalance(), context);

    expect(listCoins).toHaveBeenNthCalledWith(1, DEPOSIT, SUI_NATIVE_COIN_TYPE, 500);
    expect(listCoins).toHaveBeenNthCalledWith(2, DEPOSIT, SUI_NATIVE_COIN_TYPE, 1);
    expect(simulate).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({
      kind: 'ready',
      prepared: { depositCoins: [largest], includeBalance: false, batchWeight: 22n },
    });

    listCoins.mockResolvedValueOnce([largest]);
    simulate.mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(3)', isReceiveAbort: true }));
    listCoins.mockResolvedValueOnce([largest]);
    simulate.mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(3)', isReceiveAbort: true }));

    await expect(adapter.simulate(makeBalance(), context)).resolves.toEqual({
      kind: 'skip',
      reason: COIN_CONFLICT_REASON,
    });
  });

  it('starts with limit=1 when the previous failure was a coin conflict', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    vi.spyOn(chain, 'readAddressBalance').mockResolvedValue(0n);
    const largest = makeCoin(formatSuiAddress(randomBytes(32)), 100_000n);
    const listCoins = vi.spyOn(chain, 'listCoins').mockResolvedValueOnce([largest]);
    vi.spyOn(chain, 'simulate').mockResolvedValueOnce(makeExecution());

    const context = await adapter.getAccountState(WALLET, 0n, 0);
    await adapter.simulate(makeBalance(COIN_CONFLICT_REASON), context);

    expect(listCoins).toHaveBeenCalledWith(DEPOSIT, SUI_NATIVE_COIN_TYPE, 1);
  });

  it('skips empty deposits without calling simulate, and weights coin/balance/object counts', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    const listCoins = vi.spyOn(chain, 'listCoins');
    const readAddressBalance = vi.spyOn(chain, 'readAddressBalance');
    const simulate = vi.spyOn(chain, 'simulate').mockResolvedValue(makeExecution());
    const context = await adapter.getAccountState(WALLET, 0n, 0);

    listCoins.mockResolvedValueOnce([]);
    readAddressBalance.mockResolvedValueOnce(1n);
    await expect(adapter.simulate(makeBalance(), context)).resolves.toEqual({
      kind: 'skip',
      reason: 'empty_deposit_on_chain',
    });
    expect(simulate).not.toHaveBeenCalled();

    listCoins.mockResolvedValueOnce([]);
    readAddressBalance.mockResolvedValueOnce(100n);
    await expect(adapter.simulate(makeBalance(), context)).resolves.toMatchObject({
      kind: 'ready',
      prepared: { includeBalance: true, batchWeight: 30n },
    });

    listCoins.mockResolvedValueOnce([makeCoin(formatSuiAddress(randomBytes(32)), 100n)]);
    readAddressBalance.mockResolvedValueOnce(100n);
    await expect(adapter.simulate(makeBalance(), context)).resolves.toMatchObject({
      kind: 'ready',
      prepared: { includeBalance: true, batchWeight: 52n },
    });

    const manyCoins = Array.from({ length: 300 }, () =>
      makeCoin(formatSuiAddress(randomBytes(32)), 10n),
    );
    listCoins.mockResolvedValueOnce(manyCoins);
    readAddressBalance.mockResolvedValueOnce(0n);
    await expect(adapter.simulate(makeBalance(), context)).resolves.toMatchObject({
      kind: 'ready',
      prepared: { includeBalance: false, batchWeight: 413n },
    });
  });

  it('simulates multi-item batches once in prepareTx for exact feeCap and throws on abort', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    const context = await adapter.getAccountState(WALLET, 0n, 0);
    const makePrepared = () => ({
      item: makeBalance(),
      depositCoins: [makeCoin(formatSuiAddress(randomBytes(32)), 100n)],
      includeBalance: false,
      feeCap: 4_000_000n,
      onChainAmount: 100n,
      estimatedCostNative: 1_000_000n,
      maxFeeNative: 4_000_000n,
      batchWeight: 22n,
    });

    const simulate = vi
      .spyOn(chain, 'simulate')
      .mockResolvedValueOnce(makeExecution({ gasUsed: 1_000_000n }));
    const preparedTx = await adapter.prepareTx([makePrepared(), makePrepared()], context);

    expect(simulate).toHaveBeenCalledTimes(1);
    expect(preparedTx.feeCap).toBe(1_200_000n);

    simulate.mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(1)' }));
    await expect(adapter.prepareTx([makePrepared(), makePrepared()], context)).rejects.toThrow(
      'The batched sweep would fail: MoveAbort(1)',
    );
  });

  it('marks receive abort broadcasts as retryWithoutPenalty without counting a failure', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'send').mockResolvedValue({
      reception: 'accepted',
      answer: makeExecution({ error: 'MoveAbort(3)', isReceiveAbort: true }),
    });

    await expect(adapter.broadcast(Buffer.of(1), 'digest-1')).resolves.toEqual({
      kind: 'finalized',
      outcome: {
        txHash: 'digest-1',
        succeeded: false,
        revertReason: COIN_CONFLICT_REASON,
        retryWithoutPenalty: true,
      },
    });
  });
});
