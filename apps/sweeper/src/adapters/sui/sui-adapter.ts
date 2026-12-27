import { suiSigningDriver } from '@app/signing';
import { encodeId } from '@zkpay/core';
import { SUI_NATIVE_COIN_TYPE } from '@zkpay/sdk/sui';
import type {
  AccountState,
  AdapterCapabilities,
  AdapterOptions,
  BroadcastOutcome,
  ItemRef,
  MinedOutcome,
  PreparedItem,
  SignedTx,
  SimulationOutcome,
  TrackedTx,
  TransferItem,
  TxAdapter,
  TxStatus,
} from '../../core/adapter.js';
import { cannotPay } from '../../core/error-policy.js';
import { SuiChain, type Execution } from './sui-chain.js';
import { SuiPreconditionError } from './sui-nodes.js';
import { coinTypeOf, sumSwept, type Coin } from './sui-package.js';
import { buildSweep, encodeSigned, type SweepTerms } from './sui-transaction.js';

/** The chain takes no more coins for the gas of a transaction. */
const MOST_GAS_COINS = 256;
/** One transaction can take no more than about 510 coin objects. */
const MOST_COINS = 500;
const TRIAL_COMPUTE_UNITS = 50_000n;
const TRIAL_STORAGE_COST = 50_000_000n;

const SUI_CAPABILITIES: AdapterCapabilities = {
  maxBatchSize: 1,
  workerConcurrency: 16,
  accountModel: 'expiry',
  supportsReplacement: false,
  supportsCancel: false,
  synchronousFinality: true,
};

/** Short TTL so 16 parallel workers share 1 GetEpoch call per second without epoch staleness. */
const EPOCH_CACHE_TTL_MS = 1_000;

export interface SuiContext extends AccountState {
  readonly terms: SweepTerms;
  /** Internal adapter flag indicating this context holds the single-flight coin-consolidation lock. */
  readonly holdsConsolidation?: boolean;
}

export interface SuiPreparedBalance extends PreparedItem {
  readonly depositCoins: readonly Coin[];
  readonly feeCap: bigint;
}

function trialBudgetAt(gasPrice: bigint): bigint {
  return TRIAL_COMPUTE_UNITS * gasPrice + TRIAL_STORAGE_COST;
}

export class SuiSweepAdapter implements TxAdapter<SuiPreparedBalance, SuiContext> {
  readonly family = 'sui';
  readonly network: string;
  readonly capabilities = SUI_CAPABILITIES;

  private readonly chain: SuiChain;
  private readonly packageId: string;
  /** Gas coin `${objectId}:${version}` keys already spent by this process, preventing reuse on lagging RPC nodes. */
  private readonly spentGasCoins = new Set<string>();
  /** Coin-funded tx hashes that should wait for fullnode balance indexing before releasing consolidation. */
  private readonly pendingConsolidations = new Map<string, { readonly wallet: string; readonly spentKeys: readonly string[] }>();
  /** Single-flight promise while one worker consolidates owned `Coin<SUI>` into SIP-58 address balance. */
  private consolidationInFlight: Promise<void> | null = null;
  private releaseConsolidation: (() => void) | null = null;
  private cachedEpoch: { value: { readonly epoch: bigint; readonly gasPrice: bigint }; expiresAtMs: number } | null = null;
  private epochInFlight: Promise<{ readonly epoch: bigint; readonly gasPrice: bigint }> | null = null;
  private fundsInFlight = new Map<string, Promise<{ readonly coins: bigint; readonly balance: bigint }>>();

  constructor(private readonly options: AdapterOptions) {
    const { network, registry, pool } = options;
    this.network = network;
    const { packageId, anchor } = registry.getSchemeDeployment(network, 'sui/1') ?? {};
    if (packageId === undefined || anchor === undefined) {
      throw new Error(`No package is known for ${network}`);
    }
    this.packageId = packageId;
    this.chain = new SuiChain(pool, { packageId, registryId: anchor });
  }

  getSignerAddress(): Promise<string> {
    return this.options.signing.getAddress(suiSigningDriver);
  }

  /**
   * Sui parallel gas strategy (SIP-58 Address Balance + single-flight coin consolidation):
   * - Normal path: gas comes from the operator's SIP-58 address balance (`gasPayment = []`),
   *   enabling 16 concurrent sweep workers with zero owned-object locking and zero gas-coin pool DB.
   * - Top-up path (1 or a few `Coin<SUI>` objects with many pending payments): exactly ONE worker
   *   acquires `consolidationInFlight`, pays with up to 256 `Coin<SUI>` objects, and atomically moves
   *   all remaining SUI into the address balance via `0x2::coin::send_funds`. Sibling workers simply
   *   await `consolidationInFlight` (~250ms) and immediately fan out in parallel from the freshly
   *   populated address balance — zero equivocation, zero failed BullMQ retries.
   */
  async getAccountState(
    wallet: string,
    inFlightFeeCaps: bigint,
    inFlightCount: number,
  ): Promise<SuiContext> {
    // If a sibling worker is currently consolidating owned Coin<SUI> into SIP-58 address balance,
    // wait for it cleanly (~250ms) instead of failing with insufficient address balance!
    while (this.consolidationInFlight !== null) {
      await this.consolidationInFlight;
    }

    // Read funds first so a 429'd provider backs off immediately before subsequent cached reads.
    const funds = await this.readFundsCoalesced(wallet);
    const [deployment, epochInfo] = await Promise.all([
      this.chain.readDeployment(),
      this.readEpochCached(),
    ]);

    let gasCoins: readonly Coin[] = [];
    let spendableNative: bigint;
    let holdsConsolidation = false;

    if (funds.coins > funds.balance && inFlightCount === 0) {
      // Another worker may have claimed consolidation while we were reading funds; re-check!
      if (this.isConsolidating()) {
        return this.getAccountState(wallet, inFlightFeeCaps, inFlightCount);
      }
      this.beginConsolidation();
      holdsConsolidation = true;
      try {
        const listed = await this.chain.listCoins(wallet, SUI_NATIVE_COIN_TYPE, MOST_GAS_COINS);
        gasCoins = listed.filter(
          (coin) => !this.spentGasCoins.has(`${coin.objectId}:${coin.version}`),
        );
        spendableNative = gasCoins.reduce((sum, coin) => sum + coin.balance, 0n);
        if (gasCoins.length === 0 || spendableNative < trialBudgetAt(epochInfo.gasPrice)) {
          this.endConsolidation();
          holdsConsolidation = false;
          throw cannotPay(wallet);
        }
      } catch (error) {
        this.endConsolidation();
        throw error;
      }
    } else {
      spendableNative = funds.balance - inFlightFeeCaps;
      if (spendableNative < trialBudgetAt(epochInfo.gasPrice)) {
        throw cannotPay(wallet);
      }
    }

    return {
      terms: {
        ...deployment,
        ...epochInfo,
        wallet,
        gasCoins,
      },
      spendableNative,
      ...(holdsConsolidation && { holdsConsolidation: true, singleTxOnly: true }),
    };
  }

  releaseAccountState(context: SuiContext): void {
    if (context.holdsConsolidation) {
      this.endConsolidation();
    }
  }

  private isConsolidating(): boolean {
    return this.consolidationInFlight !== null;
  }

  private beginConsolidation(): void {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.consolidationInFlight = promise;
    this.releaseConsolidation = () => {
      if (this.consolidationInFlight === promise) {
        this.consolidationInFlight = null;
        this.releaseConsolidation = null;
      }
      release();
    };
  }

  private endConsolidation(): void {
    this.releaseConsolidation?.();
  }

  private readFundsCoalesced(
    wallet: string,
  ): Promise<{ readonly coins: bigint; readonly balance: bigint }> {
    const existing = this.fundsInFlight.get(wallet);
    if (existing !== undefined) return existing;
    const pending = this.chain.readFunds(wallet).finally(() => {
      if (this.fundsInFlight.get(wallet) === pending) this.fundsInFlight.delete(wallet);
    });
    this.fundsInFlight.set(wallet, pending);
    return pending;
  }

  private async readEpochCached(): Promise<{ readonly epoch: bigint; readonly gasPrice: bigint }> {
    if (this.cachedEpoch !== null && Date.now() < this.cachedEpoch.expiresAtMs) {
      return this.cachedEpoch.value;
    }
    if (this.epochInFlight !== null) return this.epochInFlight;
    const pending = this.chain
      .readEpoch()
      .then((value) => {
        this.cachedEpoch = { value, expiresAtMs: Date.now() + EPOCH_CACHE_TTL_MS };
        return value;
      })
      .finally(() => {
        if (this.epochInFlight === pending) this.epochInFlight = null;
      });
    this.epochInFlight = pending;
    return pending;
  }

  async simulate(
    balance: TransferItem,
    { terms }: SuiContext,
  ): Promise<SimulationOutcome<SuiPreparedBalance>> {
    const { asset, depositAddress } = balance;
    const coins = await this.chain.listCoins(depositAddress, coinTypeOf(asset), MOST_COINS);
    const buildWith = (budget: bigint): Promise<Uint8Array> =>
      buildSweep(balance, coins, budget, terms);

    const trial = await this.chain.simulate(await buildWith(trialBudgetAt(terms.gasPrice)));
    const { error, gasUsed, rebate, events } = trial;
    if (error !== null) {
      return { kind: 'failed', reason: `The sweep would fail: ${error}` };
    }

    const { merchantAmount, feeAmount } = sumSwept(events, this.packageId);
    const amount = merchantAmount + feeAmount;
    const cost = gasUsed > rebate ? gasUsed - rebate : 0n;
    if (feeAmount === 0n && amount > 0n) {
      this.options.logger.warn('treasury_gets_no_fee', { network: this.network, asset });
    }
    const feeCap = (gasUsed * 6n) / 5n;
    return {
      kind: 'ready',
      prepared: {
        item: balance,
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
    const [prepared] = items;
    if (prepared === undefined) throw new Error('Sui sweep requires exactly one prepared item');
    const { item: balance, depositCoins, feeCap } = prepared;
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
    const consolidation = this.pendingConsolidations.get(txHash);
    const result = await this.chain.send(rawTx);
    if (result.reception === 'accepted') {
      this.pendingConsolidations.delete(txHash);
      if (consolidation !== undefined && result.answer.error === null) {
        await this.waitForConsolidationIndexed(consolidation.wallet, consolidation.spentKeys);
      }
      return { kind: 'finalized', outcome: toMinedOutcome(txHash, result.answer) };
    }
    if (result.reception === 'unclear') {
      return { kind: 'unclear', reason: result.reason };
    }
    this.pendingConsolidations.delete(txHash);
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

  async getTransactionStatus(
    versions: readonly TrackedTx[],
    _claimedBalances: readonly ItemRef[],
  ): Promise<TxStatus> {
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
