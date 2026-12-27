import { suiSigningDriver } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/sdk/sui';
import type {
  AdapterCapabilities,
  BlockchainSweepAdapter,
  BroadcastOutcome,
  ClaimedBalance,
  DueBalance,
  InFlightRecord,
  InFlightStatus,
  InspectOutcome,
  MinedOutcome,
  PreparedBalance,
  SignedTx,
  SweepAdapterOptions,
  SweepContext,
} from '../../core/adapter.js';
import { cannotPay } from '../../core/error-policy.js';
import { SuiChain, type Execution } from './sui-chain.js';
import { SuiPreconditionError } from './sui-nodes.js';
import { coinTypeOf, type Coin } from './sui-package.js';
import { buildSweep, encodeSigned, type SweepTerms } from './sui-transaction.js';

/** The chain takes no more coins for the gas of a transaction. */
const MOST_GAS_COINS = 256;
/** One transaction can take no more than about 510 coin objects. */
const MOST_COINS = 500;
const TRIAL_COMPUTE_UNITS = 50_000n;
const TRIAL_STORAGE_COST = 50_000_000n;

const SUI_CAPABILITIES: AdapterCapabilities = {
  maxBatchSize: 1,
  workerConcurrency: 8,
  accountModel: 'expiry',
  supportsReplacement: false,
  supportsCancel: false,
  synchronousFinality: true,
};

export interface SuiContext extends SweepContext {
  readonly terms: SweepTerms;
}

export interface SuiPreparedBalance extends PreparedBalance {
  readonly depositCoins: readonly Coin[];
  readonly feeCap: bigint;
}

function trialBudgetAt(gasPrice: bigint): bigint {
  return TRIAL_COMPUTE_UNITS * gasPrice + TRIAL_STORAGE_COST;
}

export class SuiSweepAdapter implements BlockchainSweepAdapter<SuiPreparedBalance, SuiContext> {
  readonly family = 'sui';
  readonly network: string;
  readonly capabilities = SUI_CAPABILITIES;

  private readonly chain: SuiChain;
  /** Gas coin `${objectId}:${version}` keys already spent by this process, preventing reuse on lagging RPC nodes. */
  private readonly spentGasCoins = new Set<string>();
  /** Coin-funded tx hashes that should wait for fullnode balance indexing before releasing `signGate`. */
  private readonly pendingConsolidations = new Map<string, { readonly wallet: string; readonly spentKeys: readonly string[] }>();

  constructor(private readonly options: SweepAdapterOptions) {
    const { network, registry, pool } = options;
    this.network = network;
    const { packageId, anchor } = registry.getSchemeDeployment(network, 'sui/1') ?? {};
    if (packageId === undefined || anchor === undefined) {
      throw new Error(`No package is known for ${network}`);
    }
    this.chain = new SuiChain(pool, { packageId, registryId: anchor });
  }

  getOperatorAddress(): Promise<string> {
    return this.options.signing.getAddress(suiSigningDriver);
  }

  /**
   * Address balance (SIP-58) pays for 8 parallel sweeps safely with zero object locking.
   * When SUI arrives as owned `Coin<SUI>` objects, sets `exclusiveBroadcast = true` so
   * `SweepEngine` runs exactly ONE coin-funded sweep exclusively to move all remaining coins
   * into the address balance without risking 24-hour owned-object equivocation!
   */
  async readContext(
    wallet: string,
    inFlightFeeCaps: bigint,
    inFlightCount: number,
  ): Promise<SuiContext> {
    const { coins, balance } = await this.chain.readFunds(wallet);
    let gasCoins: readonly Coin[] = [];
    let spendableNative: bigint;
    let exclusiveBroadcast = false;

    if (coins > balance && inFlightCount === 0) {
      const listed = await this.chain.listCoins(wallet, SUI_NATIVE_COIN_TYPE, MOST_GAS_COINS);
      gasCoins = listed.filter(
        (coin) => !this.spentGasCoins.has(`${coin.objectId}:${coin.version}`),
      );
      spendableNative = gasCoins.reduce((sum, coin) => sum + coin.balance, 0n);
      exclusiveBroadcast = gasCoins.length > 0;
    } else {
      spendableNative = balance - inFlightFeeCaps;
    }

    const deployment = await this.chain.readDeployment();
    const epochInfo = await this.chain.readEpoch();
    if (spendableNative < trialBudgetAt(epochInfo.gasPrice)) {
      throw cannotPay(wallet);
    }

    return {
      terms: {
        ...deployment,
        ...epochInfo,
        wallet,
        gasCoins,
      },
      spendableNative,
      exclusiveBroadcast,
    };
  }

  async inspectBalance(
    balance: DueBalance,
    { terms }: SuiContext,
  ): Promise<InspectOutcome<SuiPreparedBalance>> {
    const { asset, depositAddress } = balance;
    const coins = await this.chain.listCoins(depositAddress, coinTypeOf(asset), MOST_COINS);
    const buildWith = (budget: bigint): Promise<Uint8Array> =>
      buildSweep(balance, coins, budget, terms);

    const trial = await this.chain.simulate(await buildWith(trialBudgetAt(terms.gasPrice)));
    const { error, gasUsed, rebate, merchantAmount, feeAmount } = trial;
    if (error !== null) {
      return { kind: 'failed', reason: `The sweep would fail: ${error}` };
    }

    const amount = merchantAmount + feeAmount;
    const cost = gasUsed > rebate ? gasUsed - rebate : 0n;
    if (feeAmount === 0n && amount > 0n) {
      this.options.logger.warn('treasury_gets_no_fee', { network: this.network, asset });
    }
    const feeCap = (gasUsed * 6n) / 5n;
    return {
      kind: 'ready',
      prepared: {
        balance,
        depositCoins: coins,
        feeCap,
        onChainAmount: amount,
        estimatedCostNative: cost,
        maxFeeNative: feeCap,
      },
    };
  }

  async buildAndSign(
    items: readonly SuiPreparedBalance[],
    { terms }: SuiContext,
  ): Promise<SignedTx> {
    const [item] = items;
    if (item === undefined) throw new Error('Sui sweep requires exactly one prepared balance');
    const { balance, depositCoins, feeCap } = item;
    // Rebuild from fresh `terms` inside signGate so post-consolidation sweeps use address balance
    // rather than stale pre-signGate gas coin objects.
    const transaction = await buildSweep(balance, depositCoins, feeCap, terms);
    const signature = await this.options.signing.signSweep(suiSigningDriver, {
      network: this.network,
      paymentIds: [encodeId(balance.idBytes)],
      transaction,
    });
    const encoded = encodeSigned(transaction, signature);
    if (terms.gasCoins.length > 0) {
      const spentKeys = terms.gasCoins.map((c) => `${c.objectId}:${c.version}`);
      for (const key of spentKeys) this.spentGasCoins.add(key);
      if (this.spentGasCoins.size > 1_024) {
        const excess = this.spentGasCoins.size - 1_024;
        let removed = 0;
        for (const key of this.spentGasCoins) {
          this.spentGasCoins.delete(key);
          removed += 1;
          if (removed >= excess) break;
        }
      }
      this.pendingConsolidations.set(encoded.txHash, { wallet: terms.wallet, spentKeys });
    }
    return {
      ...encoded,
      signerAddress: terms.wallet,
      feeCap,
      validUntil: (terms.epoch + 1n).toString(10),
    };
  }

  async broadcast(rawTx: Buffer, txHash: string): Promise<BroadcastOutcome> {
    const result = await this.chain.send(rawTx);
    const consolidation = this.pendingConsolidations.get(txHash);
    this.pendingConsolidations.delete(txHash);

    if (result.reception === 'accepted') {
      if (consolidation !== undefined) {
        await this.waitForConsolidationIndexed(consolidation.wallet, consolidation.spentKeys);
      }
      return { kind: 'finalized', outcome: toMinedOutcome(txHash, result.answer) };
    }
    if (result.reception === 'unclear') {
      return { kind: 'unclear', reason: result.reason };
    }
    const isPrecondition = result.errors.some((err) => err instanceof SuiPreconditionError);
    return {
      kind: 'refused',
      reason: result.reason,
      category: isPrecondition ? 'precondition_failed' : 'tx_rejected',
    };
  }

  /**
   * After a coin-funded sweep consolidates remaining `Coin<SUI>` into the wallet's SIP-58
   * address balance, wait briefly (while `signGate` is still held) until the fullnode indexes
   * the new address balance so parallel sibling workers immediately switch to address-balance gas.
   */
  private async waitForConsolidationIndexed(
    wallet: string,
    spentKeys: readonly string[],
  ): Promise<void> {
    const deadline = Date.now() + 3_000;
    const spent = new Set(spentKeys);
    while (Date.now() < deadline) {
      try {
        const [{ balance }, coins] = await Promise.all([
          this.chain.readFunds(wallet),
          this.chain.listCoins(wallet, SUI_NATIVE_COIN_TYPE, MOST_GAS_COINS),
        ]);
        const stillShowsSpent = coins.some((c) => spent.has(`${c.objectId}:${c.version}`));
        if (!stillShowsSpent && balance > 0n) return;
      } catch {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }

  async checkInFlight(
    versions: readonly InFlightRecord[],
    _claimedBalances: readonly ClaimedBalance[],
  ): Promise<InFlightStatus> {
    const tx = versions[0];
    if (tx === undefined) return { kind: 'expired', reason: 'Missing transaction record' };

    // Fast read-only check first: if a prior ExecuteTransaction timed out after landing on-chain,
    // settle immediately without re-executing.
    const existing = await this.chain.findTransaction(tx.txHash);
    if (existing !== 'not_found' && existing !== 'unknown') {
      return { kind: 'mined', outcome: toMinedOutcome(tx.txHash, existing) };
    }

    const result = await this.chain.send(tx.rawTx);
    if (result.reception === 'accepted') {
      return { kind: 'mined', outcome: toMinedOutcome(tx.txHash, result.answer) };
    }

    if (result.reception === 'refused') {
      const found = await this.chain.findTransaction(tx.txHash);
      if (found !== 'not_found' && found !== 'unknown') {
        return { kind: 'mined', outcome: toMinedOutcome(tx.txHash, found) };
      }
      if (found === 'not_found' || !result.errors.some((e) => e instanceof SuiPreconditionError)) {
        return { kind: 'expired', reason: result.reason };
      }
      return { kind: 'pending', shouldResend: false };
    }

    // Unclear execution: check whether `validUntil` (maxEpoch) has passed and transaction is absent
    if (tx.validUntil !== null) {
      try {
        const { epoch } = await this.chain.readEpoch();
        if (epoch > BigInt(tx.validUntil)) {
          const found = await this.chain.findTransaction(tx.txHash);
          if (found !== 'not_found' && found !== 'unknown') {
            return { kind: 'mined', outcome: toMinedOutcome(tx.txHash, found) };
          }
          if (found === 'not_found') {
            return { kind: 'expired', reason: 'Transaction expired past maxEpoch' };
          }
        }
      } catch {
        // Providers are unreachable right now; keep transaction in flight until they answer.
      }
    }

    return { kind: 'pending', shouldResend: false };
  }
}

function toMinedOutcome(txHash: string, execution: Execution): MinedOutcome {
  return {
    txHash,
    succeeded: execution.error === null,
    ...(execution.error !== null && { revertReason: `The transaction failed: ${execution.error}` }),
  };
}
