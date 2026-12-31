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
  PreparedTx,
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
import { buildSweep, buildSweepBatch, encodeSigned, type SweepTerms } from './sui-transaction.js';

/** The chain takes no more for one transaction. */
const MOST_GAS_COINS = 256;
/** One transaction can take no more than about 510 coin objects. */
const MOST_COINS = 500;
const TRIAL_COMPUTE_UNITS = 50_000n;
const TRIAL_STORAGE_COST = 50_000_000n;
const MAX_BATCH_WEIGHT = 660n;
const BALANCE_SWEEP_WEIGHT = 30n;
const COIN_SWEEP_WEIGHT = 22n;
const MAX_COINS_PER_PTB = 480n;

const SUI_CAPABILITIES: AdapterCapabilities = {
  maxBatchSize: 30,
  maxBatchWeight: MAX_BATCH_WEIGHT,
  workerConcurrency: 16,
  accountModel: 'expiry',
  supportsReplacement: false,
  supportsCancel: false,
  synchronousFinality: true,
};

const EPOCH_CACHE_TTL_MS = 1_000;
export const COIN_CONFLICT_REASON = 'A coin changed before the sweep ran';
export const CONGESTION_REASON = 'The Registry was too busy to run the sweep';

export interface SuiContext extends AccountState {
  readonly terms: SweepTerms;
  readonly holdsConsolidation?: boolean;
}

export interface SuiPreparedBalance extends PreparedItem {
  readonly depositCoins: readonly Coin[];
  readonly includeBalance: boolean;
  readonly feeCap: bigint;
}

/**
 * A sweep fails when one of its coins is gone, and a stranger can send a coin and take it away again.
 * Without the smallest ones, up to 1% of the money, that costs more than it is worth.
 */
function leaveOutSmallest(
  { threshold }: TransferItem,
  coinsLargestFirst: readonly Coin[],
  fromBalance: bigint,
): readonly Coin[] {
  const total = coinsLargestFirst.reduce((sum, { balance }) => sum + balance, fromBalance);
  const most = total - total / 100n;
  let missing = (most > threshold ? most : threshold) - fromBalance;
  const kept: Coin[] = [];
  for (const coin of coinsLargestFirst) {
    if (missing <= 0n) break;
    kept.push(coin);
    missing -= coin.balance;
  }
  return kept;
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
  /** As `objectId:version`. A node that lags still lists coins that we have spent. */
  private readonly spentGasCoins = new Set<string>();
  private readonly pendingConsolidations = new Map<string, { readonly wallet: string; readonly spentKeys: readonly string[] }>();
  private consolidationInFlight: Promise<void> | null = null;
  private releaseConsolidation: (() => void) | null = null;
  private consolidationGeneration = 0;
  private cachedEpoch: { value: { readonly epoch: bigint; readonly gasPrice: bigint }; expiresAtMs: number } | null = null;
  private epochInFlight: Promise<{ readonly epoch: bigint; readonly gasPrice: bigint }> | null = null;
  private fundsInFlight = new Map<string, Promise<{ readonly coins: bigint; readonly balance: bigint }>>();
  private gasCoinsInFlight = new Map<string, Promise<Coin[]>>();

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
   * Gas comes from the wallet's address balance (SIP-58), which parallel sweeps can share. Coin
   * objects cannot be shared: of two transactions that name the same coin only one runs. So one
   * sweep at a time pays with the coins and moves the rest to the address balance, while the others
   * wait.
   */
  async getAccountState(
    wallet: string,
    inFlightFeeCaps: bigint,
    inFlightCount: number,
  ): Promise<SuiContext> {
    while (this.consolidationInFlight !== null) {
      await this.consolidationInFlight;
    }

    const generation = this.consolidationGeneration;
    // Not together with the reads below, so that a provider that limits us gets its pause first.
    const funds = await this.readFundsCoalesced(wallet);
    if (this.isConsolidating() || this.consolidationGeneration !== generation) {
      return this.getAccountState(wallet, inFlightFeeCaps, inFlightCount);
    }
    const [deployment, epochInfo] = await Promise.all([
      this.chain.readDeployment(),
      this.readEpochCached(),
    ]);

    let gasCoins: readonly Coin[] = [];
    let spendableNative: bigint;
    let holdsConsolidation = false;

    const useAddressBalance = (): bigint => {
      const spendable = funds.balance - inFlightFeeCaps;
      if (spendable < trialBudgetAt(epochInfo.gasPrice)) {
        throw cannotPay(wallet);
      }
      return spendable;
    };

    if (funds.coins > funds.balance && inFlightCount === 0) {
      if (this.isConsolidating()) {
        return this.getAccountState(wallet, inFlightFeeCaps, inFlightCount);
      }
      // Decide from AddressOwner coins only, so a stranger's party coin cannot break gas consolidation.
      const listed = await this.listGasCoinsCoalesced(wallet);
      if (this.isConsolidating() || this.consolidationGeneration !== generation) {
        return this.getAccountState(wallet, inFlightFeeCaps, inFlightCount);
      }
      const usable = listed.filter(
        (coin) => !this.spentGasCoins.has(`${coin.objectId}:${coin.version}`),
      );
      const usableTotal = usable.reduce((sum, coin) => sum + coin.balance, 0n);
      if (usable.length > 0 && usableTotal > funds.balance) {
        this.beginConsolidation();
        holdsConsolidation = true;
        gasCoins = usable.filter(
          (coin) => !this.spentGasCoins.has(`${coin.objectId}:${coin.version}`),
        );
        spendableNative = gasCoins.reduce((sum, coin) => sum + coin.balance, 0n);
        if (gasCoins.length === 0 || spendableNative < trialBudgetAt(epochInfo.gasPrice)) {
          this.endConsolidation();
          throw cannotPay(wallet);
        }
      } else {
        spendableNative = useAddressBalance();
      }
    } else {
      spendableNative = useAddressBalance();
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
    if (this.consolidationInFlight !== null) {
      this.consolidationGeneration += 1;
    }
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

  private listGasCoinsCoalesced(wallet: string): Promise<Coin[]> {
    const existing = this.gasCoinsInFlight.get(wallet);
    if (existing !== undefined) return existing;
    const pending = this.chain
      .listCoins(wallet, SUI_NATIVE_COIN_TYPE, MOST_GAS_COINS)
      .finally(() => {
        if (this.gasCoinsInFlight.get(wallet) === pending) this.gasCoinsInFlight.delete(wallet);
      });
    this.gasCoinsInFlight.set(wallet, pending);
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

  batchGroupKey({ asset }: TransferItem): readonly string[] {
    return [asset];
  }

  async simulate(
    balance: TransferItem,
    { terms }: SuiContext,
  ): Promise<SimulationOutcome<SuiPreparedBalance>> {
    const { asset, depositAddress } = balance;
    const coinType = coinTypeOf(asset);
    const trialBudget = trialBudgetAt(terms.gasPrice);
    const listCoins = () => this.chain.listCoins(depositAddress, coinType, MOST_COINS);
    const [allCoins, addressBalance] = await Promise.all([
      listCoins(),
      this.chain.readAddressBalance(depositAddress, coinType),
    ]);
    const includeBalance = addressBalance > 1n;
    const fromBalance = includeBalance ? addressBalance : 0n;
    let coins =
      balance.lastError === COIN_CONFLICT_REASON
        ? leaveOutSmallest(balance, allCoins, fromBalance)
        : allCoins;
    if (coins.length === 0 && !includeBalance) {
      return { kind: 'skip', reason: 'empty_deposit_on_chain' };
    }
    let trial = await this.chain.simulate(
      await buildSweep(balance, coins, trialBudget, terms, includeBalance),
    );
    if (trial.isReceiveAbort) {
      coins = leaveOutSmallest(balance, await listCoins(), fromBalance);
      trial = await this.chain.simulate(
        await buildSweep(balance, coins, trialBudget, terms, includeBalance),
      );
      if (trial.isReceiveAbort) {
        return { kind: 'skip', reason: COIN_CONFLICT_REASON };
      }
    }
    const { error, gasUsed, rebate, events } = trial;
    if (error !== null) {
      return { kind: 'failed', reason: `The sweep would fail: ${error}` };
    }

    const cost = gasUsed > rebate ? gasUsed - rebate : 0n;
    const feeCap = (gasUsed * 6n) / 5n;
    const computeWeight =
      (includeBalance ? BALANCE_SWEEP_WEIGHT : 0n) +
      (coins.length > 0 ? COIN_SWEEP_WEIGHT : 0n);
    const coinObjectWeight =
      coins.length > 0
        ? (BigInt(coins.length) * MAX_BATCH_WEIGHT + MAX_COINS_PER_PTB - 1n) / MAX_COINS_PER_PTB
        : 0n;
    const batchWeight = computeWeight > coinObjectWeight ? computeWeight : coinObjectWeight;
    return {
      kind: 'ready',
      prepared: {
        item: balance,
        depositCoins: coins,
        includeBalance,
        feeCap,
        onChainAmount: sumSwept(events, this.packageId),
        estimatedCostNative: cost,
        maxFeeNative: feeCap,
        batchWeight,
      },
    };
  }

  async prepareTx(
    items: readonly SuiPreparedBalance[],
    context: SuiContext,
  ): Promise<PreparedTx> {
    if (items.length === 0) throw new Error('Sui sweep requires at least one prepared item');
    const { terms } = context;
    const entries = items.map(({ item: balance, depositCoins: coins, includeBalance }) => ({
      balance,
      coins,
      includeBalance,
    }));

    if (items.length === 1) {
      const only = items[0];
      if (only === undefined) throw new Error('Sui sweep requires at least one prepared item');
      const feeCap = only.feeCap;
      const transaction = await buildSweepBatch(entries, feeCap, terms);
      return { feeCap, sign: () => this.signTransaction(transaction, items, feeCap, terms) };
    }

    const sumCaps = items.reduce((sum, item) => sum + item.feeCap, 0n);
    const trialBudget = sumCaps < context.spendableNative ? sumCaps : context.spendableNative;
    const trialTx = await buildSweepBatch(entries, trialBudget, terms);
    const trial = await this.chain.simulate(trialTx);
    if (trial.error !== null) {
      if (
        sumCaps > context.spendableNative &&
        /InsufficientGas|GasBalanceTooLow/i.test(trial.error)
      ) {
        throw cannotPay(terms.wallet);
      }
      throw new Error(`The batched sweep would fail: ${trial.error}`);
    }
    const feeCap = (trial.gasUsed * 6n) / 5n;
    const transaction = await buildSweepBatch(entries, feeCap, terms);
    return { feeCap, sign: () => this.signTransaction(transaction, items, feeCap, terms) };
  }

  private async signTransaction(
    transaction: Uint8Array,
    items: readonly SuiPreparedBalance[],
    feeCap: bigint,
    terms: SweepTerms,
  ): Promise<SignedTx> {
    const signature = await this.options.signing.signSweep(suiSigningDriver, {
      network: this.network,
      paymentIds: items.map(({ item: { idBytes } }) => encodeId(idBytes)),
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
        // Nobody can tell the epoch right now, so the transaction stays in flight.
      }
    }

    return { kind: 'pending', shouldResend: false };
  }
}

function toMinedOutcome(txHash: string, execution: Execution): MinedOutcome {
  const { error, isReceiveAbort, isCancelledForCongestion } = execution;
  if (error === null) return { txHash, succeeded: true };
  const failed = { txHash, succeeded: false };
  if (isReceiveAbort) {
    return { ...failed, revertReason: COIN_CONFLICT_REASON, revertCategory: 'item_changed' };
  }
  if (isCancelledForCongestion) {
    return { ...failed, revertReason: CONGESTION_REASON, revertCategory: 'chain_busy' };
  }
  return { ...failed, revertReason: `The transaction failed: ${error}` };
}
