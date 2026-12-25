import { randomBytes } from 'node:crypto';
import { RpcProviderPool } from '@app/chain';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { Transaction } from '@mysten/sui/transactions';
import { decodeId, encodeId } from '@zkpay/core';
import { createRegistryClient } from '@zkpay/registry';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import { SUI_NATIVE_COIN_TYPE, formatSuiAddress } from '@zkpay/sdk/sui';
import { buildSweep, type SuiUnsignedSweepPayload } from '@zkpay/sdk/sui/sweep';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FamilyAdapter, ScannedBlock } from '../../apps/monitor/src/families/adapter.js';
import { createSuiAdapter } from '../../apps/monitor/src/families/sui.js';
import { lookupOf, watchedPayment } from '../payment-lookup.js';
import { mintPayment } from '../payments.js';
import { NETWORK, SuiNetwork, type Money } from './sui-network.js';
import { TestCoin } from './test-coin.js';

type Payment = Awaited<ReturnType<typeof mintPayment>> & { readonly depositAddress: string };

describe('the Sui monitor on a real network', () => {
  /** Pays for the sweeps, so that what the bank does leaves their gas alone. */
  const stranger = new Ed25519Keypair();
  const resources = new AsyncDisposableStack();
  let sui: SuiNetwork;
  let coin: TestCoin;
  let adapter: FamilyAdapter;

  beforeAll(async () => {
    sui = await SuiNetwork.start(resources);
    coin = await TestCoin.issueOn(sui);
    const gas = Array.from({ length: 8 }, () => 1_000_000_000n);
    await sui.pay({ to: stranger.toSuiAddress(), coins: gas });
    const pool = new RpcProviderPool({
      network: NETWORK,
      providers: [
        { name: 'local', url: sui.url, transport: 'grpc', capabilities: { trace: false } },
      ],
    });
    const registry = createRegistryClient(sui.snapshot);
    adapter = createSuiAdapter({ network: NETWORK, pool, registry });
  });

  afterAll(async () => {
    adapter.close?.();
    await resources.disposeAsync();
  });

  async function pay({ coin: paidIn, ...money }: Omit<Money, 'to'>): Promise<Payment> {
    const asset = paidIn === undefined ? sui.nativeCoin : coin.asset;
    const payment = await mintPayment(asset, formatSuiAddress(randomBytes(32)), sui.snapshot);
    const to = payment.depositAddress as string;
    await sui.pay({ to, coin: paidIn, ...money });
    return { ...payment, depositAddress: to };
  }

  async function sweepOf(
    payment: Payment,
    coinType: string = SUI_NATIVE_COIN_TYPE,
  ): Promise<Transaction> {
    const { id: caip19, decimals } = coinType === coin.type ? coin.asset : sui.nativeCoin;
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
        packageId: sui.deployment.packageId ?? '',
      },
    );
    return (payload as SuiUnsignedSweepPayload).transaction;
  }

  /** Runs `change` between building and sending, as a simulation would stop a doomed sweep. */
  async function readAfter(
    transaction: Transaction,
    payments: readonly Payment[],
    change: () => Promise<unknown> = () => Promise.resolve(),
  ): Promise<ScannedBlock> {
    const bytes = await transaction.build({ client: sui.client });
    await change();
    const result = await sui.client.core.signAndExecuteTransaction({
      signer: stranger,
      transaction: bytes,
    });
    const { digest } = result.Transaction ?? result.FailedTransaction;
    await sui.waitFor(digest);
    const { response } = await sui.client.ledgerService.getTransaction({
      digest,
      readMask: { paths: ['checkpoint'] },
    });
    const watched = payments.map(({ depositAddress }) => watchedPayment(NETWORK, depositAddress));
    return adapter.scanner.readBlock(response.transaction?.checkpoint ?? 0n, lookupOf(...watched));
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

  it('records a payout that the issuer of the coin refuses', async () => {
    const payment = await pay({ coin, coins: [2_000_000n], balance: 3_000_000n });
    const sweep = await sweepOf(payment, coin.type);

    const { candidates, sweepFacts } = await readAfter(sweep, [payment], () =>
      coin.freeze(formatSuiAddress(payment.destination as Buffer)),
    );

    expect(candidates).toEqual([]);
    expect(sweepFacts).toMatchObject([{ kind: 'deferred', asset: coin.asset.id }]);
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
    const sweep = await sweepOf(payment, coin.type);

    const { sweepFacts } = await readAfter(sweep, [payment], () => coin.pause());

    expect(sweepFacts).toMatchObject([{ kind: 'deferred', asset: coin.asset.id }]);
  });
});
