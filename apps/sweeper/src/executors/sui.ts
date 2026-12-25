import type { OperatorTxEntity } from '@app/db';
import { mapConcurrently } from '@app/domain';
import { TransactionDataBuilder } from '@mysten/sui/transactions';
import { encodeId } from '@zkpay/core';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/sdk/sui';
import type { BroadcastResult } from '../broadcast.js';
import type { DueBalance } from '../sweep-store.js';
import type { CanSign, SweepExecutor, SweepExecutorOptions } from './contract.js';
import { CONCURRENCY } from './inspection.js';
import { SuiChain } from './sui-chain.js';
import { inspect, trialBudgetAt, type SuiSweep } from './sui-inspection.js';
import { encodeSigned, type Coin } from './sui-transaction.js';
import { cannotPay, spendableOf, takeAffordable } from './wallet.js';

const MOST_IN_FLIGHT = 50;
/** The chain takes no more coins for the gas of a transaction. */
const MOST_GAS_COINS = 256;

export class SuiSweepExecutor implements SweepExecutor {
  private readonly chain: SuiChain;

  constructor(private readonly options: SweepExecutorOptions) {
    const { network, registry, pool } = options;
    const { packageId, anchor } = registry.getSchemeDeployment(network, 'sui/1') ?? {};
    if (packageId === undefined || anchor === undefined) {
      throw new Error(`No package is known for ${network}`);
    }
    this.chain = new SuiChain(pool, { packageId, registryId: anchor });
  }

  async trackInFlight(): Promise<number> {
    const { store } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return MOST_IN_FLIGHT;
    await mapConcurrently(inFlight, CONCURRENCY, (transaction) => this.send(transaction));
    return MOST_IN_FLIGHT - (await store.listInFlight()).length;
  }

  async sweep(balances: readonly DueBalance[], canSign: CanSign): Promise<void> {
    const { network, signing, store, economics, logger } = this.options;
    const { chain } = this;
    const wallet = await signing.getSuiSignerAddress();
    const { gasCoins, spendable } = await this.readGas(wallet);
    const terms = {
      ...(await chain.readDeployment()),
      ...(await chain.readEpoch()),
      wallet,
      gasCoins,
    };
    if (spendable < trialBudgetAt(terms.gasPrice)) throw cannotPay(wallet);

    const { sweeps, failures, postponed } = await inspect(balances, {
      network,
      chain,
      economics,
      logger,
      terms,
    });
    await store.fail(failures);
    await store.postpone(postponed);

    const next = gasCoins.length === 0 ? sweeps : sweeps.slice(0, 1);
    const affordable = takeAffordable(next, spendable);
    await mapConcurrently(affordable, CONCURRENCY, (sweep) => this.sweepOne(sweep, wallet, canSign));
    if (affordable.length < next.length) throw cannotPay(wallet);
  }

  /**
   * The address balance pays for many sweeps at once, coins pay for only one. That one moves them
   * into the address balance, so any SUI that is sent to the wallet will do.
   */
  private async readGas(
    wallet: string,
  ): Promise<{ readonly gasCoins: readonly Coin[]; readonly spendable: bigint }> {
    const { coins, balance } = await this.chain.readFunds(wallet);
    const inFlight = await this.options.store.listInFlight();
    if (coins <= balance || inFlight.length > 0) {
      return { gasCoins: [], spendable: spendableOf(balance, inFlight) };
    }
    const gasCoins = await this.chain.listCoins(wallet, SUI_NATIVE_COIN_TYPE, MOST_GAS_COINS);
    return { gasCoins, spendable: gasCoins.reduce((sum, coin) => sum + coin.balance, 0n) };
  }

  private async sweepOne(
    { balance, transaction, feeCap }: SuiSweep,
    wallet: string,
    canSign: CanSign,
  ): Promise<void> {
    if (!canSign()) return;
    const { signing, store, network } = this.options;
    const signature = await signing.signSuiSweep({
      network,
      paymentIds: [encodeId(balance.idBytes)],
      transaction,
    });
    const stored = await store.reserve(
      {
        signerAddress: wallet,
        rawTx: encodeSigned(transaction, signature),
        txHash: TransactionDataBuilder.getDigestFromBytes(transaction),
        feeCap: feeCap.toString(10),
      },
      [balance],
    );
    if ((await this.send(stored)) === 'refused') await store.postpone([balance]);
  }

  /** The answer of a node that takes a transaction is final. */
  private async send(transaction: OperatorTxEntity): Promise<BroadcastResult['reception']> {
    const { store } = this.options;
    const result = await this.chain.send(transaction);
    if (result.reception === 'accepted') {
      const { error } = result.answer;
      await store.settle([transaction], {
        txHash: transaction.txHash,
        ...(error === null ? {} : { revertReason: `The transaction failed: ${error}` }),
      });
    } else {
      await store.recordReception(transaction, result);
    }
    return result.reception;
  }
}
