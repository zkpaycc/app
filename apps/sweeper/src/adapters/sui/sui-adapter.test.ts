import { randomBytes } from 'node:crypto';
import { RpcProviderPool } from '@app/chain';
import { createLogger } from '@app/domain';
import type { SigningService } from '@app/signing';
import type { SuiClientTypes } from '@mysten/sui/client';
import type { SuiGrpcClient } from '@mysten/sui/grpc';
import { FAMILY_CODES, encodePayload } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import {
  SUI_NATIVE_COIN_TYPE,
  deriveSuiRegistryId,
  deriveSuiRegistryIdRaw,
  formatSuiAddress,
  parseSuiAddress,
} from '@zkpay/chains/sui';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { providerAt } from '../../../../../test/provider-at.js';
import { CANCELLED_TRANSACTION } from '../../../../../test/sui/cancelled-transaction.js';
import { grpcWebAnswer } from '../../../../../test/sui/grpc-web-answer.js';
import type { MinedOutcome, TransferItem } from '../../core/adapter.js';
import { CONFLICT_REASON, CONGESTION_REASON, SuiSweepAdapter } from './sui-adapter.js';
import { SuiChain, type Execution } from './sui-chain.js';
import type { SuiNodes } from './sui-nodes.js';
import type { Coin } from './sui-package.js';

const WALLET = formatSuiAddress(randomBytes(32));
const DEPOSIT = formatSuiAddress(randomBytes(32));
const DEST = randomBytes(32);
const DIGEST = randomBytes(32);
const ROOT_ID = formatSuiAddress(randomBytes(32));
const REGISTRY_ID = deriveSuiRegistryId(ROOT_ID, 0n);
const REGISTRY_1_ID = deriveSuiRegistryId(ROOT_ID, 1n);
const PACKAGE_ID = formatSuiAddress(randomBytes(32));
const ID_BYTES = Buffer.from(
  encodePayload({
    family: FAMILY_CODES.sui,
    scheme: 1,
    networkRef: Uint8Array.from(Buffer.from('6957a23e', 'hex')),
    anchor: parseSuiAddress(REGISTRY_ID),
    destination: DEST,
    nonce: randomBytes(16),
  }),
);
const VALID_DIGEST = '11111111111111111111111111111111';

function rootBcs(rootId: string, count: bigint): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(40);
  bytes.set(parseSuiAddress(rootId), 0);
  new DataView(bytes.buffer).setBigUint64(32, count, true);
  return bytes;
}

function registryBcs(registryId: string, rootId: string, index: bigint): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(72);
  bytes.set(parseSuiAddress(registryId), 0);
  bytes.set(parseSuiAddress(rootId), 32);
  new DataView(bytes.buffer).setBigUint64(64, index, true);
  return bytes;
}

function makeBalance(change: Partial<TransferItem> = {}): TransferItem {
  return {
    digest: DIGEST,
    asset: 'sui:testnet/slip44:784',
    threshold: 2n,
    idBytes: ID_BYTES,
    depositAddress: DEPOSIT,
    destination: DEST,
    attempts: 0,
    lastError: null,
    maxBatchSize: null,
    ...change,
  };
}

function makeCoin(objectId: string, balance: bigint, version = '1'): Coin {
  return { objectId, version, digest: VALID_DIGEST, balance };
}

function makeExecution(overrides: Partial<Execution> = {}): Execution {
  return {
    error: null,
    isConflict: false,
    isCancelledForCongestion: false,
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
      d.caip2 === 'sui:testnet'
        ? {
            ...d,
            anchor: REGISTRY_ID,
            rootId: ROOT_ID,
            registries: [REGISTRY_ID] as [string],
            packageId: PACKAGE_ID,
          }
        : d,
    ),
  };
  return new SuiSweepAdapter({
    network: 'sui:testnet',
    pool: { read: vi.fn(), broadcast: vi.fn() } as unknown as RpcProviderPool,
    registry: createRegistryClient(snapshot),
    signing: {
      getAddress: vi.fn().mockResolvedValue(WALLET),
      signSweep: vi.fn().mockResolvedValue('sig'),
    } as unknown as SigningService,
    logger: createLogger('test', { sink: () => undefined }),
  });
}

function makeChain(core: object): SuiChain {
  const chain = new SuiChain({} as RpcProviderPool, {
    packageId: PACKAGE_ID,
    rootId: ROOT_ID,
  });
  const { nodes } = chain as unknown as { nodes: SuiNodes };
  vi.spyOn(nodes, 'read').mockImplementation((_label, question) =>
    question({ core } as SuiGrpcClient, new AbortController().signal),
  );
  return chain;
}

describe('SuiChain', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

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
    const chain = makeChain({ listCoins: listCoinsMock });

    const coins = await chain.listCoins(DEPOSIT, SUI_NATIVE_COIN_TYPE, 2);

    expect(listCoinsMock).toHaveBeenCalledTimes(2);
    expect(coins.map(({ objectId, balance }) => ({ objectId, balance }))).toEqual([
      { objectId: '0xlarge', balance: 5_000n },
      { objectId: '0xmedium', balance: 2_000n },
    ]);
  });

  it.each([
    ['took a coin first', 'transfer', '3', true],
    ['emptied the address balance first', 'funds_accumulator', '5', true],
    ['has nothing to do with the failure', 'deposit', '5', false],
  ])('tells whether somebody else %s', async (_case, module, abortCode, isConflict) => {
    const error = {
      $kind: 'MoveAbort',
      message: 'abort',
      MoveAbort: { abortCode, location: { package: '0x2', module } },
    };
    const gasUsed = { computationCost: '1', storageCost: '1', storageRebate: '0' };
    const failed = { status: { success: false, error }, effects: { gasUsed }, events: [] };
    const chain = makeChain({
      simulateTransaction: () => Promise.resolve({ FailedTransaction: failed }),
    });

    await expect(chain.simulate(Uint8Array.of(1))).resolves.toMatchObject({
      error: 'abort',
      isConflict,
    });
  });

  it('tells a transaction that Sui cancelled because the Registry was busy', async () => {
    vi.stubGlobal('fetch', () => Promise.resolve(grpcWebAnswer(CANCELLED_TRANSACTION)));
    const pool = new RpcProviderPool({
      network: 'sui:testnet',
      providers: [providerAt('https://node.example.test')],
    });
    const chain = new SuiChain(pool, { packageId: PACKAGE_ID, rootId: ROOT_ID });

    await expect(chain.findTransaction('digest-1')).resolves.toMatchObject({
      error: expect.stringContaining('ExecutionCancelledDueToSharedObjectCongestion') as string,
      isCancelledForCongestion: true,
      isConflict: false,
      gasUsed: 1_988_000n,
      rebate: 987_901n,
      events: [],
    });
  });
  it('validates Root and Registry BCS contents and rejects forged root or index', async () => {
    const getObjects = vi.fn().mockImplementation(({ objectIds }: { readonly objectIds: string[] }) => {
      const id = objectIds[0] ?? '';
      if (id === ROOT_ID) {
        return Promise.resolve({
          objects: [
            {
              objectId: ROOT_ID,
              type: `${PACKAGE_ID}::deposit::Root`,
              owner: { $kind: 'Shared', Shared: { initialSharedVersion: '1' } },
              content: rootBcs(ROOT_ID, 2n),
            },
          ],
        });
      }
      return Promise.resolve({
        objects: [
          {
            objectId: REGISTRY_1_ID,
            type: `${PACKAGE_ID}::deposit::Registry`,
            owner: { $kind: 'Shared', Shared: { initialSharedVersion: '7' } },
            content: registryBcs(REGISTRY_1_ID, ROOT_ID, 1n),
          },
        ],
      });
    });
    const chain = makeChain({ getObjects });

    await expect(chain.readRootCount()).resolves.toBe(2);
    await expect(chain.readRegistry(REGISTRY_1_ID)).resolves.toEqual({
      shared: { objectId: REGISTRY_1_ID, initialSharedVersion: '7' },
      index: 1,
    });

    getObjects.mockResolvedValueOnce({
      objects: [
        {
          objectId: REGISTRY_ID,
          type: `${PACKAGE_ID}::deposit::Registry`,
          owner: { $kind: 'Shared', Shared: { initialSharedVersion: '1' } },
          content: registryBcs(REGISTRY_ID, formatSuiAddress(randomBytes(32)), 0n),
        },
      ],
    });
    await expect(chain.readRegistry(REGISTRY_ID)).rejects.toThrow('failed BCS root verification');
  });
});

describe('SuiSweepAdapter', () => {
  const shared = () => ({ objectId: formatSuiAddress(randomBytes(32)), initialSharedVersion: '1' });

  function stubChain(adapter: SuiSweepAdapter) {
    const chain = (adapter as unknown as { chain: SuiChain }).chain;
    vi.spyOn(chain, 'readBaseDeployment').mockResolvedValue({
      chain: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
      accumulatorRoot: shared(),
    });
    vi.spyOn(chain, 'readRootCount').mockResolvedValue(2);
    vi.spyOn(chain, 'readRegistry').mockImplementation((id) =>
      Promise.resolve({
        shared: { objectId: id, initialSharedVersion: '1' },
        index: id === REGISTRY_1_ID ? 1 : 0,
      }),
    );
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
    expect(state.baseTerms.gasCoins).toEqual([]);
    expect(state.spendableNative).toBe(5_000_000_000n);
  });

  it('leaves dust out after a receive abort, and skips if it aborts again', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    vi.spyOn(chain, 'readAddressBalance').mockResolvedValue(0n);
    const largest = makeCoin(formatSuiAddress(randomBytes(32)), 100_000n);
    const dust = makeCoin(formatSuiAddress(randomBytes(32)), 1n);
    vi.spyOn(chain, 'listCoins').mockResolvedValue([largest, dust]);
    const simulate = vi
      .spyOn(chain, 'simulate')
      .mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(3)', isConflict: true }))
      .mockResolvedValueOnce(makeExecution());

    const context = await adapter.getAccountState(WALLET, 0n, 0);
    const outcome = await adapter.simulate(makeBalance(), context);

    expect(simulate).toHaveBeenCalledTimes(2);
    expect(outcome).toMatchObject({
      kind: 'ready',
      prepared: { depositCoins: [largest], includeBalance: false, batchWeight: 22n },
    });

    simulate.mockResolvedValue(makeExecution({ error: 'MoveAbort(3)', isConflict: true }));

    await expect(adapter.simulate(makeBalance(), context)).resolves.toEqual({
      kind: 'skip',
      reason: CONFLICT_REASON,
    });
  });

  it('reads the address balance again after somebody else took it', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    vi.spyOn(chain, 'readAddressBalance').mockResolvedValueOnce(5_000n).mockResolvedValue(0n);
    const coin = makeCoin(formatSuiAddress(randomBytes(32)), 600n);
    vi.spyOn(chain, 'listCoins').mockResolvedValue([coin]);
    vi.spyOn(chain, 'simulate')
      .mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(5)', isConflict: true }))
      .mockResolvedValueOnce(makeExecution());
    const context = await adapter.getAccountState(WALLET, 0n, 0);

    await expect(adapter.simulate(makeBalance(), context)).resolves.toMatchObject({
      kind: 'ready',
      prepared: { depositCoins: [coin], includeBalance: false },
    });
  });

  it.each([
    ['dust', { inBalance: 0n, coins: [600n, 500n, 1n], taken: 2, takesBalance: false }],
    ['nothing that is worth more than 1%', { inBalance: 0n, coins: [600n, 500n, 12n], taken: 3, takesBalance: false }],
    ['nothing that the threshold needs', { inBalance: 0n, coins: [999n, 1n], taken: 2, takesBalance: false }],
    ['dust next to an address balance', { inBalance: 700n, coins: [500n, 1n], taken: 1, takesBalance: true }],
    ['all coins next to a large address balance', { inBalance: 5_000n, coins: [9n, 1n], taken: 0, takesBalance: true }],
    ['an address balance of dust next to coins', { inBalance: 2n, coins: [600n, 500n], taken: 2, takesBalance: false }],
    ['nothing for a balance of 1 unit, which stays', { inBalance: 1n, coins: [999n, 5n], taken: 2, takesBalance: false }],
  ])('leaves out %s after a conflict', async (_, { inBalance, coins, taken, takesBalance }) => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    vi.spyOn(chain, 'readAddressBalance').mockResolvedValue(inBalance);
    const listed = coins.map((worth) => makeCoin(formatSuiAddress(randomBytes(32)), worth));
    vi.spyOn(chain, 'listCoins').mockResolvedValue(listed);
    vi.spyOn(chain, 'simulate').mockResolvedValue(makeExecution());
    const context = await adapter.getAccountState(WALLET, 0n, 0);

    const outcome = await adapter.simulate(
      makeBalance({ threshold: 1_000n, lastError: CONFLICT_REASON }),
      context,
    );

    expect(outcome).toMatchObject({
      prepared: { depositCoins: listed.slice(0, taken), includeBalance: takesBalance },
    });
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
    const makePrepared = (registryId = REGISTRY_ID, index = 0) => ({
      item: makeBalance(),
      registryId,
      registry: { shared: { objectId: registryId, initialSharedVersion: '1' }, index },
      depositCoins: [makeCoin(formatSuiAddress(randomBytes(32)), 100n)],
      includeBalance: false,
      feeCap: 4_000_000n,
      onChainAmount: 100n,
      estimatedCostNative: 1_000_000n,
      batchWeight: 22n,
    });

    const simulate = vi
      .spyOn(chain, 'simulate')
      .mockResolvedValueOnce(makeExecution({ gasUsed: 1_000_000n }));
    const preparedTx = await adapter.prepareTx([makePrepared(), makePrepared()], context);

    expect(simulate).toHaveBeenCalledTimes(1);
    expect(preparedTx.feeCap).toBe(1_200_000n);

    await expect(
      adapter.prepareTx([makePrepared(REGISTRY_ID, 0), makePrepared(REGISTRY_1_ID, 1)], context),
    ).rejects.toThrow('Cannot mix multiple Sui registries');

    simulate.mockResolvedValueOnce(makeExecution({ error: 'MoveAbort(1)' }));
    await expect(adapter.prepareTx([makePrepared(), makePrepared()], context)).rejects.toThrow(
      'The batched sweep would fail: MoveAbort(1)',
    );
  });

  it('discovers shards from Root.count, partitions by registry, and passes registryIndex to signer', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    const signing = (adapter as unknown as { options: { signing: { signSweep: ReturnType<typeof vi.fn> } } }).options.signing;
    vi.spyOn(chain, 'readFunds').mockResolvedValue({ coins: 0n, balance: 5_000_000_000n });
    const anchors = await adapter.resolveAnchors({ refresh: true });
    expect(anchors).toEqual([
      Buffer.from(deriveSuiRegistryIdRaw(parseSuiAddress(ROOT_ID), 0n)),
      Buffer.from(deriveSuiRegistryIdRaw(parseSuiAddress(ROOT_ID), 1n)),
    ]);

    const idBytes1 = Buffer.from(
      encodePayload({
        family: FAMILY_CODES.sui,
        scheme: 1,
        networkRef: Uint8Array.from(Buffer.from('6957a23e', 'hex')),
        anchor: parseSuiAddress(REGISTRY_1_ID),
        destination: DEST,
        nonce: randomBytes(16),
      }),
    );
    const balance1 = makeBalance({ idBytes: idBytes1 });
    expect(adapter.batchPartitionKey(makeBalance())).toBe(REGISTRY_ID);
    expect(adapter.batchPartitionKey(balance1)).toBe(REGISTRY_1_ID);

    const context = await adapter.getAccountState(WALLET, 0n, 0);
    const preparedTx = await adapter.prepareTx(
      [
        {
          item: balance1,
          registryId: REGISTRY_1_ID,
          registry: { shared: { objectId: REGISTRY_1_ID, initialSharedVersion: '2' }, index: 1 },
          depositCoins: [makeCoin(formatSuiAddress(randomBytes(32)), 100n)],
          includeBalance: false,
          feeCap: 4_000_000n,
          onChainAmount: 100n,
          estimatedCostNative: 1_000_000n,
          batchWeight: 22n,
        },
      ],
      context,
    );
    await preparedTx.sign();
    expect(signing.signSweep).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ registryIndex: 1 }),
    );
  });

  it.each<[string, Partial<Execution>, Partial<MinedOutcome>]>([
    [
      'whose coin has changed',
      { error: 'MoveAbort(3)', isConflict: true },
      { revertReason: CONFLICT_REASON, revertCategory: 'item_changed' },
    ],
    [
      'that the chain cancels because the Registry is busy',
      { error: 'ExecutionCancelledDueToSharedObjectCongestion', isCancelledForCongestion: true },
      { revertReason: CONGESTION_REASON, revertCategory: 'chain_busy' },
    ],
  ])('blames no payment for a sweep %s', async (_name, failure, cause) => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    const answer = makeExecution(failure);
    vi.spyOn(chain, 'send').mockResolvedValue({ reception: 'accepted', answer });

    await expect(adapter.broadcast(Buffer.of(1), 'digest-1')).resolves.toEqual({
      kind: 'finalized',
      outcome: { txHash: 'digest-1', succeeded: false, ...cause },
    });
  });

  it('gives any other failed sweep no category', async () => {
    const adapter = makeAdapter();
    const chain = stubChain(adapter);
    const answer = makeExecution({ error: 'AddressDeniedForCoin' });
    vi.spyOn(chain, 'send').mockResolvedValue({ reception: 'accepted', answer });

    const revertReason = 'The transaction failed: AddressDeniedForCoin';
    await expect(adapter.broadcast(Buffer.of(1), 'digest-1')).resolves.toEqual({
      kind: 'finalized',
      outcome: { txHash: 'digest-1', succeeded: false, revertReason },
    });
  });
});
