import { randomBytes } from 'node:crypto';
import { RpcProviderPool } from '@app/chain';
import { PaymentEntity } from '@app/db';
import { createLogger } from '@app/domain';
import {
  BlockProcessor,
  ChainMonitor,
  createSuiAdapter,
  type BlockAdapter,
  type BlockData,
  type MatchedMoves,
} from '@app/monitor';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { decodeId, encodeId } from '@zkpay/core';
import { createRegistryClient } from '@zkpay/registry';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress } from '@zkpay/chains/sui';
import { buildSweep, type SuiUnsignedSweepPayload } from '@zkpay/chains/sui/sweep';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { lookupOf, watchedPayment } from '../payment-lookup.js';
import { insertPayment, mintPayment } from '../payments.js';
import { providerAt } from '../provider-at.js';
import { REDIS_URL, openEmptyDatabase } from '../stores.js';
import { NETWORK, SuiNetwork, type Money } from './sui-network.js';
import { TestCoin } from './test-coin.js';

type Payment = Awaited<ReturnType<typeof mintPayment>> & { readonly depositAddress: string };

describe('the Sui monitor on a real network', () => {
  const stranger = new Ed25519Keypair();
  const resources = new AsyncDisposableStack();
  let sui: SuiNetwork;
  let coin: TestCoin;
  let adapter: BlockAdapter;
  let dataSource: DataSource;
  let redis: Redis;

  beforeAll(async () => {
    sui = await SuiNetwork.connectOrStart(resources);
    coin = await TestCoin.issueOn(sui);
    const gas = Array.from({ length: 8 }, () => 1_000_000_000n);
    await sui.pay({ to: stranger.toSuiAddress(), coins: gas });
    const pool = new RpcProviderPool({
      network: NETWORK,
      providers: [providerAt(sui.url, { transport: 'grpc' })],
    });
    const registry = createRegistryClient(sui.snapshot);
    adapter = createSuiAdapter({ network: NETWORK, pool, registry });
    dataSource = await openEmptyDatabase();
    redis = new Redis(REDIS_URL);
    await redis.flushdb();
  });

  afterAll(async () => {
    adapter.close?.();
    await Promise.all([redis.quit(), dataSource.destroy()]);
    await resources.disposeAsync();
  });

  async function pay({ coin: paidIn, ...money }: Omit<Money, 'to'>): Promise<Payment> {
    const asset = paidIn?.asset ?? sui.nativeCoin;
    const payment = await mintPayment(asset, formatSuiAddress(randomBytes(32)), sui.snapshot);
    const to = payment.depositAddress as string;
    await sui.pay({ to, coin: paidIn, ...money });
    return { ...payment, depositAddress: to };
  }

  async function sweepOf(payment: Payment, paidIn?: TestCoin): Promise<Transaction> {
    const { id: caip19, decimals } = paidIn?.asset ?? sui.nativeCoin;
    const coinType = paidIn?.type ?? SUI_NATIVE_COIN_TYPE;
    const { objects } = await sui.client.core.listCoins({
      owner: payment.depositAddress,
      coinType,
    });
    const coins = objects.map(({ objectId, balance, ...of }) => ({
      ...of,
      coinObjectId: objectId,
      balance: BigInt(balance),
    }));
    const { payload } = await buildSweep(
      decodeId(encodeId(payment.idBytes as Buffer)),
      anchorFromRegistry(sui.snapshot, 'sui', 1, NETWORK),
      [{ caip19, decimals, raw: new TextEncoder().encode(coinType) }],
      {
        sender: stranger.toSuiAddress(),
        coinsByAsset: { [caip19]: coins },
        includeEmptyBalanceCall: true,
      },
    );
    return (payload as SuiUnsignedSweepPayload).transaction;
  }

  async function readAfter(
    transaction: Transaction,
    payments: readonly Payment[],
    change: () => Promise<unknown> = () => Promise.resolve(),
  ): Promise<MatchedMoves> {
    const bytes = await transaction.build({ client: sui.client });
    await change();
    const result = await sui.client.core.signAndExecuteTransaction({
      signer: stranger,
      transaction: bytes,
    });
    const { digest } = result.Transaction ?? result.FailedTransaction;
    await sui.waitFor(digest);
    const watched = payments.map(({ depositAddress }) => watchedPayment(NETWORK, depositAddress));
    const processor = new BlockProcessor({
      payments: lookupOf(...watched),
      logger: createLogger('test', { sink: () => undefined }),
    });
    return processor.match(await readBlockOf(digest));
  }

  async function readBlockOf(digest: string): Promise<BlockData> {
    const { response } = await sui.client.ledgerService.getTransaction({
      digest,
      readMask: { paths: ['checkpoint'] },
    });
    return adapter.scanner.readBlock(response.transaction?.checkpoint ?? 0n);
  }

  it('credits payments next to a sweep, also one as large as the sweep', async () => {
    const swept = await pay({ coins: [1_000n, 5_000n], balance: 7_000n });
    const other = await pay({ coins: [1n] });
    const transaction = await sweepOf(swept);
    const [same, few] = transaction.splitCoins(transaction.gas, [13_000n, 111n]);
    transaction.transferObjects([same], swept.depositAddress);
    transaction.transferObjects([few], other.depositAddress);

    const { candidates, sweepFacts } = await readAfter(transaction, [swept, other]);

    expect(candidates.map(({ payment, amount }) => [payment.address, amount])).toEqual([
      [other.depositAddress, 111n],
      [swept.depositAddress, 13_000n],
    ]);
    expect(sweepFacts).toMatchObject([
      { kind: 'swept', merchantAmount: 5_970n, feeAmount: 30n },
      { kind: 'swept', merchantAmount: 6_965n, feeAmount: 35n },
    ]);
  });

  it.each<[string, Omit<Money, 'to'>, (payment: Payment) => string]>([
    [
      'the merchant',
      { coins: [2_000_000n], balance: 3_000_000n },
      ({ destination }) => formatSuiAddress(destination as Buffer),
    ],
    /** The nodes refuse a sweep of coin objects then, so that one never reaches a block. */
    ['the `Registry`', { balance: 3_000_000n }, () => sui.deployment.anchor],
  ])('records a payout that the issuer refuses by blocking %s', async (_, money, addressOf) => {
    const refused = await TestCoin.issueOn(sui);
    const payment = await pay({ coin: refused, ...money });
    const sweep = await sweepOf(payment, refused);

    const { candidates, sweepFacts } = await readAfter(sweep, [payment], () =>
      refused.freeze(addressOf(payment)),
    );

    expect(candidates).toEqual([]);
    expect(sweepFacts).toMatchObject([{ kind: 'deferred', asset: refused.asset.id }]);
  });

  it('records a payout that the issuer refuses by blocking the fees in the `Registry`', async () => {
    const refused = await TestCoin.issueOn(sui);
    const first = await pay({ coin: refused, coins: [2_000_000n] });
    await readAfter(await sweepOf(first, refused), [first]);
    const payment = await pay({ coin: refused, coins: [2_000_000n] });
    const sweep = await sweepOf(payment, refused);

    const { sweepFacts } = await readAfter(sweep, [payment], async () =>
      refused.freeze(await sui.findFeesField(refused.type)),
    );

    expect(sweepFacts).toMatchObject([{ kind: 'deferred', asset: refused.asset.id }]);
  });

  it('records nothing when somebody else took the money first', async () => {
    const payment = await pay({ coins: [1_000n] });
    const sweep = await sweepOf(payment);

    const { candidates, sweepFacts } = await readAfter(sweep, [payment], async () => {
      const first = await sweepOf(payment);
      first.setSender(sui.bank.toSuiAddress());
      await sui.run(first);
    });

    expect(candidates).toEqual([]);
    expect(sweepFacts).toEqual([]);
  });

  it('records a payout of a coin that is paused for everybody', async () => {
    const payment = await pay({ coin, balance: 2_000_000n });
    const sweep = await sweepOf(payment, coin);

    const { sweepFacts } = await readAfter(sweep, [payment], () => coin.pause());

    expect(sweepFacts).toMatchObject([{ kind: 'deferred', asset: coin.asset.id }]);
  });

  it('tells who collected the fees', async () => {
    const paidIn = await TestCoin.issueOn(sui);
    const payment = await pay({ coin: paidIn, coins: [2_000_000n] });
    await readAfter(await sweepOf(payment, paidIn), [payment]);

    const txHash = await sui.collectFees(paidIn.type);

    expect((await readBlockOf(txHash)).feeCollections).toEqual([
      {
        txHash,
        asset: paidIn.asset.id,
        amount: 10_000n,
        collectedBy: sui.bank.toSuiAddress(),
      },
    ]);
  });

  it('tracks normal, party-only, and mixed Sui payments through ChainMonitor', async () => {
    const registry = createRegistryClient(sui.snapshot);
    const pool = new RpcProviderPool({
      network: NETWORK,
      providers: [providerAt(sui.url, { transport: 'grpc' })],
    });
    const normal = await mintPayment(
      sui.nativeCoin,
      formatSuiAddress(randomBytes(32)),
      sui.snapshot,
    );
    const partyOnly = await mintPayment(
      sui.nativeCoin,
      formatSuiAddress(randomBytes(32)),
      sui.snapshot,
    );
    const mixed = await mintPayment(
      sui.nativeCoin,
      formatSuiAddress(randomBytes(32)),
      sui.snapshot,
    );
    await insertPayment(dataSource, { ...normal, kind: 'single', amount: '5000' });
    await insertPayment(dataSource, { ...partyOnly, kind: 'single', amount: '7000' });
    await insertPayment(dataSource, { ...mixed, kind: 'single', amount: '5000' });

    const firstCheckpoint = await adapter.scanner.tip(0n);
    await sui.pay(
      { to: normal.depositAddress as string, coins: [5_000n] },
      { to: partyOnly.depositAddress as string, partyCoins: [7_000n] },
      { to: mixed.depositAddress as string, coins: [5_000n], partyCoins: [9_000n] },
    );

    const monitor = new ChainMonitor({
      adapter: createSuiAdapter({ network: NETWORK, pool, registry }),
      dataSource,
      redis,
      registry,
      firstBlock: firstCheckpoint,
      logger: createLogger('test', { sink: () => undefined }),
    });
    try {
      await monitor.runOnce();
      const repo = dataSource.getRepository(PaymentEntity);
      expect(await repo.findOneByOrFail({ digest: normal.digest as Buffer })).toMatchObject({
        status: 'paid',
        receivedConfirmed: '5000',
        settlementStatus: 'none',
      });
      expect(await repo.findOneByOrFail({ digest: partyOnly.digest as Buffer })).toMatchObject({
        status: 'waiting',
        receivedConfirmed: '0',
      });
      expect(await repo.findOneByOrFail({ digest: mixed.digest as Buffer })).toMatchObject({
        status: 'paid',
        receivedConfirmed: '5000',
      });

      const sweepTx = await sweepOf(normal as Payment);
      const sweepBytes = await sweepTx.build({ client: sui.client });
      const sweepResult = await sui.client.core.signAndExecuteTransaction({
        signer: stranger,
        transaction: sweepBytes,
      });
      const sweepDigest = (sweepResult.Transaction ?? sweepResult.FailedTransaction).digest;
      await sui.waitFor(sweepDigest);

      await monitor.runOnce();
      expect(await repo.findOneByOrFail({ digest: normal.digest as Buffer })).toMatchObject({
        status: 'paid',
        settlementStatus: 'forwarded',
      });
    } finally {
      await monitor.stop();
    }
  });
});
