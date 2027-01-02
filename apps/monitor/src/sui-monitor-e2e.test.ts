import { RegistryProvider, RpcProviderPool } from '@app/chain';
import { PaymentEntity, paymentColumnsOf } from '@app/db';
import { createLogger } from '@app/domain';
import { bcs } from '@mysten/sui/bcs';
import { decodeId, encodeId } from '@zkpay/core';
import { createRegistryClient } from '@zkpay/registry';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import {
  deriveSuiDepositRaw,
  deriveSuiRegistryIdRaw,
  formatSuiAddress,
  parseSuiAddress,
  suiAdapter,
} from '@zkpay/chains/sui';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import { insertPayment, mintPayment } from '../../../test/payments.js';
import { providerAt } from '../../../test/provider-at.js';
import { REDIS_URL, openEmptyDatabase } from '../../../test/stores.js';
import { SuiNode } from '../../../test/sui/sui-node.js';
import { createSuiAdapter } from './adapters/sui/sui-adapter.js';
import { encodeSuiCoinCaip19 } from './adapters/sui/sui-coin-type.js';
import { ChainMonitor } from './core/chain-monitor.js';

const SweptEvent = bcs.struct('Swept', {
  registry: bcs.Address,
  deposit: bcs.Address,
  destination: bcs.Address,
  digest: bcs.byteVector(),
  coinType: bcs.string(),
  merchantAmount: bcs.u64(),
  feeAmount: bcs.u64(),
});

const NETWORK = 'sui:testnet';
const SUI_TYPE = `0x${'2'.padStart(64, '0')}::sui::SUI`;
const USDC_TYPE = `0x${'0c'.repeat(32)}::usdc::USDC`;
const SUI_ASSET = `${NETWORK}/slip44:784`;
const USDC_ASSET = encodeSuiCoinCaip19(NETWORK, USDC_TYPE);

const bytesOf = (byte: number): Uint8Array => new Uint8Array(32).fill(byte);

const SENDER = formatSuiAddress(bytesOf(0x12));
const MERCHANT = bytesOf(0x33);

describe('the monitor on Sui', () => {
  const baseClient = new RegistryProvider().client;
  const baseSnapshot = baseClient.getSnapshot();
  const deployment = baseClient.getSchemeDeployment(NETWORK, 'sui/1');
  if (deployment?.packageId === undefined) {
    throw new Error(`No Sui deployment for ${NETWORK}`);
  }
  const REGISTRY = parseSuiAddress(deployment.anchor);
  const ROOT_ID = deployment.rootId;
  if (ROOT_ID === undefined) throw new Error(`No Sui rootId for ${NETWORK}`);
  const PACKAGE = deployment.packageId;
  const snapshot = {
    ...baseSnapshot,
    assets: [
      ...baseSnapshot.assets,
      {
        id: USDC_ASSET,
        network: NETWORK,
        symbol: 'TESTUSDC',
        name: 'Test USD Coin',
        decimals: 6,
        standard: 'coin',
        contract: USDC_TYPE,
        sweepThreshold: '1000',
      },
    ],
  };
  const registry = createRegistryClient(snapshot);

  let dataSource: DataSource;
  let redis: Redis;
  let node: SuiNode;
  let monitor: ChainMonitor | undefined;

  beforeAll(async () => {
    dataSource = await openEmptyDatabase();
    redis = new Redis(REDIS_URL);
  });

  beforeEach(async () => {
    await dataSource.query('TRUNCATE events, transfers, payments CASCADE');
    await redis.flushdb();
    node = await SuiNode.start();
  });

  afterEach(async () => {
    await monitor?.stop();
    monitor = undefined;
    await node.close();
  });

  afterAll(async () => {
    await redis.quit();
    await dataSource.destroy();
  });

  function startMonitor(
    options: { readonly firstBlock?: bigint; readonly depth?: number } = {},
  ): ChainMonitor {
    const pool = new RpcProviderPool({
      network: NETWORK,
      providers: [providerAt(node.url, { transport: 'grpc' })],
    });
    const effectiveRegistry =
      options.depth === undefined
        ? registry
        : createRegistryClient({
            ...registry.getSnapshot(),
            networks: registry.getSnapshot().networks.map((network) =>
              network.caip2 === NETWORK
                ? { ...network, finality: { kind: 'depth', value: options.depth ?? 0, reorgWindow: 32 } }
                : network,
            ),
          });
    const adapter = createSuiAdapter({
      network: NETWORK,
      pool,
      registry: effectiveRegistry,
    });
    monitor = new ChainMonitor({
      adapter,
      dataSource,
      redis,
      registry: effectiveRegistry,
      firstBlock: options.firstBlock ?? 10n,
      pollIntervalMs: 25,
      retryDelayMs: 25,
      logger: createLogger('test', { sink: () => undefined }),
    });
    return monitor;
  }

  async function registerDeposit(
    asset: string,
    amount: bigint,
    registryBytes?: Uint8Array,
  ): Promise<{ readonly deposit: string; readonly digest: Buffer; readonly registry: Uint8Array }> {
    const minted = await mintPayment(
      { id: asset, network: NETWORK },
      formatSuiAddress(MERCHANT),
      snapshot,
    );
    const chosenRegistry = registryBytes ?? minted.anchor;
    if (chosenRegistry === undefined) throw new Error('Minted Sui payment has no anchor');
    if (registryBytes === undefined) {
      const saved = await insertPayment(dataSource, {
        ...minted,
        kind: 'single',
        amount: amount.toString(10),
      });
      const expectedDeposit = formatSuiAddress(
        deriveSuiDepositRaw(chosenRegistry, MERCHANT, saved.digest),
      );
      expect(saved.depositAddress).toBe(expectedDeposit);
      return { deposit: saved.depositAddress, digest: saved.digest, registry: chosenRegistry };
    }
    const baseDecoded = decodeId(encodeId(minted.idBytes as Uint8Array));
    const reId = decodeId(encodeId({ ...baseDecoded.fields, anchor: registryBytes }));
    const network = registry.getNetwork(NETWORK);
    const listedAsset = registry.getAsset(asset);
    if (!network || !listedAsset) throw new Error('missing network or asset');
    const verified = anchorFromRegistry(snapshot, 'sui', 1, NETWORK, undefined, registryBytes);
    const deposit = await suiAdapter.deriveDeposit(reId, verified);
    const saved = await insertPayment(dataSource, {
      ...paymentColumnsOf({ id: reId, network, asset: listedAsset, adapter: suiAdapter, deposit }),
      sweepThreshold: listedAsset.sweepThreshold,
      kind: 'single',
      amount: amount.toString(10),
    });
    const expectedDeposit = formatSuiAddress(
      deriveSuiDepositRaw(chosenRegistry, MERCHANT, saved.digest),
    );
    expect(saved.depositAddress).toBe(expectedDeposit);
    return { deposit: saved.depositAddress, digest: saved.digest, registry: chosenRegistry };
  }

  function readPayment(digest: Buffer): Promise<PaymentEntity> {
    return dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });
  }

  it('follows a payment from seen to paid and forwarded', async () => {
    const { deposit, digest, registry: reg } = await registerDeposit(SUI_ASSET, 2_500_000_000n);
    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'pay-tx-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '2500000000' }],
          events: { events: [] },
        },
      ],
    });

    const mon = startMonitor({ firstBlock: 10n });
    await mon.runOnce();

    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '2500000000',
      settlementStatus: 'none',
    });

    const sweptBytes = SweptEvent.serialize({
      registry: formatSuiAddress(reg),
      deposit,
      destination: formatSuiAddress(MERCHANT),
      digest,
      coinType: SUI_TYPE.slice(2),
      merchantAmount: 2_487_500_000,
      feeAmount: 12_500_000,
    }).toBytes();
    node.addCheckpoint(11n, {
      transactions: [
        {
          digest: 'sweep-tx-11',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '-2500000000' }],
          events: {
            events: [
              { eventType: `${PACKAGE}::deposit::Swept`, contents: { value: sweptBytes } },
            ],
          },
        },
      ],
    });

    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      settlementStatus: 'forwarded',
    });
  });

  it('counts a payment made through the contract as paid and forwarded at once, with nothing left to sweep', async () => {
    const { deposit, digest, registry: reg } = await registerDeposit(SUI_ASSET, 2_500_000_000n);
    const sweptBytes = SweptEvent.serialize({
      registry: formatSuiAddress(reg),
      deposit,
      destination: formatSuiAddress(MERCHANT),
      digest,
      coinType: SUI_TYPE.slice(2),
      merchantAmount: 2_487_500_000,
      feeAmount: 12_500_000,
    }).toBytes();
    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'direct-pay-tx-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [],
          events: {
            events: [
              { eventType: `${PACKAGE}::deposit::Swept`, contents: { value: sweptBytes } },
            ],
          },
        },
      ],
    });

    const mon = startMonitor({ firstBlock: 10n });
    await mon.runOnce();

    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '2500000000',
      settlementStatus: 'forwarded',
    });
    const unswept = await dataSource.query<{ count: string }[]>(
      'SELECT COUNT(*)::text AS count FROM unswept_balances',
    );
    expect(unswept[0]?.count).toBe('0');
  });

  it('detects and confirms a streamed checkpoint over gRPC', async () => {
    const { deposit, digest } = await registerDeposit(SUI_ASSET, 1_000_000_000n);
    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'stream-tx-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '1000000000' }],
          events: { events: [] },
        },
      ],
    });

    const mon = startMonitor({ firstBlock: 10n });
    mon.start();

    await eventually(async () => {
      expect(await readPayment(digest)).toMatchObject({
        status: 'paid',
        receivedConfirmed: '1000000000',
      });
    });
  });

  it('persists a refused coin payout as deferred', async () => {
    const { deposit, digest, registry: reg } = await registerDeposit(USDC_ASSET, 2_000_000n);
    const inputs = [
      { objectId: formatSuiAddress(reg) },
      {},
      { pure: MERCHANT },
      { pure: bcs.byteVector().serialize(digest).toBytes() },
    ];
    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'pay-usdc-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: USDC_TYPE, amount: '2000000' }],
          events: { events: [] },
        },
        {
          digest: 'denied-sweep-10',
          transaction: {
            sender: SENDER,
            kind: {
              data: {
                oneofKind: 'programmableTransaction',
                programmableTransaction: {
                  inputs,
                  commands: [
                    {
                      command: {
                        oneofKind: 'moveCall',
                        moveCall: {
                          package: PACKAGE,
                          module: 'deposit',
                          function: 'sweep_coins',
                          typeArguments: [USDC_TYPE],
                          arguments: inputs.map((_, index) => ({ input: index })),
                        },
                      },
                    },
                  ],
                },
              },
            },
          },
          effects: {
            status: {
              success: false,
              error: {
                errorDetails: {
                  oneofKind: 'coinDenyListError',
                  coinDenyListError: {
                    address: formatSuiAddress(MERCHANT),
                    coinType: USDC_TYPE.slice(2),
                  },
                },
              },
            },
          },
          balanceChanges: [],
          events: { events: [] },
        },
      ],
    });

    const mon = startMonitor({ firstBlock: 10n });
    await mon.runOnce();

    expect(await readPayment(digest)).toMatchObject({
      status: 'held',
      settlementStatus: 'held',
    });
  });

  it('waits for registry depth finality before confirming', async () => {
    const { deposit, digest } = await registerDeposit(SUI_ASSET, 500_000_000n);
    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'depth-tx-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '500000000' }],
          events: { events: [] },
        },
      ],
    });
    node.addCheckpoint(11n);

    const mon = startMonitor({ firstBlock: 10n, depth: 2 });
    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'seen',
      receivedPending: '500000000',
      receivedConfirmed: '0',
    });

    node.addCheckpoint(12n);
    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      receivedConfirmed: '500000000',
    });
  });

  it('tracks and settles a payment on an unlisted future Registry shard without restarting', async () => {
    const futureRegistry = deriveSuiRegistryIdRaw(parseSuiAddress(ROOT_ID), 9n);
    const { deposit, digest } = await registerDeposit(SUI_ASSET, 1_000_000_000n, futureRegistry);
    expect(formatSuiAddress(REGISTRY)).not.toBe(formatSuiAddress(futureRegistry));

    node.addCheckpoint(10n, {
      transactions: [
        {
          digest: 'future-pay-10',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '1000000000' }],
          events: { events: [] },
        },
      ],
    });
    const sweptBytes = SweptEvent.serialize({
      registry: formatSuiAddress(futureRegistry),
      deposit,
      destination: formatSuiAddress(MERCHANT),
      digest,
      coinType: SUI_TYPE.slice(2),
      merchantAmount: 995_000_000,
      feeAmount: 5_000_000,
    }).toBytes();
    node.addCheckpoint(11n, {
      transactions: [
        {
          digest: 'future-sweep-11',
          transaction: { sender: SENDER, kind: { data: { oneofKind: undefined } } },
          effects: { status: { success: true } },
          balanceChanges: [{ address: deposit, coinType: SUI_TYPE, amount: '-1000000000' }],
          events: {
            events: [
              { eventType: `${PACKAGE}::deposit::Swept`, contents: { value: sweptBytes } },
            ],
          },
        },
      ],
    });

    const mon = startMonitor({ firstBlock: 10n });
    await mon.runOnce();
    expect(await readPayment(digest)).toMatchObject({
      status: 'paid',
      settlementStatus: 'forwarded',
    });
  });
});
