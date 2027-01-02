import { suiSigningDriver } from '@app/signing';
import { decodePayload, encodeId } from '@zkpay/core';
import { activeAnchors } from '@zkpay/registry';
import {
  SUI_NATIVE_COIN_TYPE,
  deriveSuiRegistryIdRaw,
  formatSuiAddress,
  parseSuiAddress,
} from '@zkpay/sdk/sui';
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
import { SuiChain, type Execution, type ResolvedRegistry } from './sui-chain.js';
import { SuiPreconditionError } from './sui-nodes.js';
import { coinTypeOf, sumSwept, type Coin, type SharedObject } from './sui-package.js';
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
const ROOT_REFRESH_COOLDOWN_MS = 60_000;
/** In smallest units. `sweep_balance` does nothing for an address balance that is not larger. */
const LEFT_BY_THE_CONTRACT = 1n;
export const CONFLICT_REASON = 'The money changed before the sweep ran';
export const CONGESTION_REASON = 'The Registry was too busy to run the sweep';

export interface BaseSweepTerms extends Omit<SweepTerms, 'contract'> {
  readonly accumulatorRoot: SharedObject;
}

export interface SuiContext extends AccountState {
  readonly baseTerms: BaseSweepTerms;
  readonly holdsConsolidation?: boolean;
}

export interface SuiPreparedBalance extends PreparedItem {
  readonly registryId: string;
  readonly registry: ResolvedRegistry;
  readonly depositCoins: readonly Coin[];
  readonly includeBalance: boolean;
  readonly feeCap: bigint;
}

interface Money {
  readonly coins: readonly Coin[];
  readonly addressBalance: bigint;
}

interface SweepAttempt extends Money {
  readonly trial: Execution;
}

/**
 * A sweep fails when a part of the money is gone, and a stranger can send some and take it away again.
 * Without the smallest parts, up to 1% of the money, that costs more than it is worth.
 */
function leaveOutSmallest(
  { threshold }: TransferItem,
  { coins, addressBalance }: Money,
): Money {
  const largestFirst = [
    ...coins.map((coin) => ({ amount: coin.balance, coin })),
    { amount: addressBalance, coin: undefined },
  ].sort((a, b) => (a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : 0));
  const total = largestFirst.reduce((sum, { amount }) => sum + amount, 0n);
  const most = total - total / 100n;
  let missing = most > threshold ? most : threshold;
  const kept = largestFirst.filter(({ amount }) => {
    const isNeeded = missing > 0n;
    missing -= amount;
    return isNeeded;
  });
  return {
    coins: kept.flatMap(({ coin }) => coin ?? []),
    addressBalance: kept.some(({ coin }) => coin === undefined) ? addressBalance : 0n,
  };
}

function trialBudgetAt(gasPrice: bigint): bigint {
  return TRIAL_COMPUTE_UNITS * gasPrice + TRIAL_STORAGE_COST;
}

export class SuiSweepAdapter implements TxAdapter<SuiPreparedBalance, SuiContext> {
  readonly network: string;
  readonly capabilities = SUI_CAPABILITIES;

  private readonly chain: SuiChain;
  private readonly packageId: string;
  private readonly rootId: string;
  private readonly baseAnchors: readonly Buffer[];
  private knownAnchors: readonly Buffer[];
  private lastAnchorsRefreshAtMs = 0;
  private anchorsInFlight: Promise<readonly Buffer[]> | null = null;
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
    const deployment = registry.getSchemeDeployment(network, 'sui/1');
    const { packageId, rootId } = deployment ?? {};
    if (deployment === undefined || packageId === undefined || rootId === undefined) {
      throw new Error(`No sui/1 package with rootId is known for ${network}`);
    }
    this.packageId = packageId;
    this.rootId = rootId;
    this.baseAnchors = activeAnchors(deployment).map((anchor) => Buffer.from(parseSuiAddress(anchor)));
    this.knownAnchors = this.baseAnchors;
    this.chain = new SuiChain(pool, { packageId, rootId });
  }

  async resolveAnchors(options: { readonly refresh?: boolean } = {}): Promise<readonly Buffer[]> {
    if (!options.refresh) return this.knownAnchors;
    if (
      this.lastAnchorsRefreshAtMs > 0 &&
      Date.now() - this.lastAnchorsRefreshAtMs < ROOT_REFRESH_COOLDOWN_MS
    ) {
      return this.knownAnchors;
    }
    if (this.anchorsInFlight !== null) return this.anchorsInFlight;
    const pending = this.refreshAnchors().finally(() => {
      if (this.anchorsInFlight === pending) this.anchorsInFlight = null;
    });
    this.anchorsInFlight = pending;
    return pending;
  }

  private async refreshAnchors(): Promise<readonly Buffer[]> {
    try {
      const count = await this.chain.readRootCount();
      const rootBytes = parseSuiAddress(this.rootId);
      const merged = new Map<string, Buffer>();
      for (const anchor of this.baseAnchors) merged.set(anchor.toString('hex'), anchor);
      for (let index = 0; index < count; index += 1) {
        const derived = Buffer.from(deriveSuiRegistryIdRaw(rootBytes, BigInt(index)));
        merged.set(derived.toString('hex'), derived);
      }
      this.knownAnchors = [...merged.values()];
      this.lastAnchorsRefreshAtMs = Date.now();
    } catch (error) {
      this.options.logger.warn('sui_root_read_failed', {
        network: this.network,
        root_id: this.rootId,
        error,
      });
    }
    return this.knownAnchors;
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
      this.chain.readBaseDeployment(),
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
      baseTerms: {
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

  batchPartitionKey({ idBytes }: TransferItem): string {
    return formatSuiAddress(decodePayload(idBytes).fields.anchor);
  }

  async simulate(
    balance: TransferItem,
    { baseTerms }: SuiContext,
  ): Promise<SimulationOutcome<SuiPreparedBalance>> {
    const registryId = this.batchPartitionKey(balance);
    const registry = await this.chain.readRegistry(registryId);
    const terms = this.termsFor(baseTerms, registry);
    const first = await this.trySweep(balance, terms, balance.lastError === CONFLICT_REASON);
    const attempt =
      first?.trial.isConflict === true ? await this.trySweep(balance, terms, true) : first;
    if (attempt === undefined) return { kind: 'skip', reason: 'empty_deposit_on_chain' };
    const { coins, addressBalance, trial } = attempt;
    const includeBalance = addressBalance > 0n;
    if (trial.isConflict) return { kind: 'skip', reason: CONFLICT_REASON };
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
        registryId,
        registry,
        depositCoins: coins,
        includeBalance,
        feeCap,
        onChainAmount: sumSwept(events, this.packageId),
        estimatedCostNative: cost,
        batchWeight,
      },
    };
  }

  private termsFor(baseTerms: BaseSweepTerms, registry: ResolvedRegistry): SweepTerms {
    const { accumulatorRoot, ...rest } = baseTerms;
    return {
      ...rest,
      contract: {
        packageId: this.packageId,
        registry: registry.shared,
        accumulatorRoot,
      },
    };
  }

  private async trySweep(
    balance: TransferItem,
    terms: SweepTerms,
    withoutSmallest: boolean,
  ): Promise<SweepAttempt | undefined> {
    const all = await this.readMoney(balance);
    const money = withoutSmallest ? leaveOutSmallest(balance, all) : all;
    const { coins, addressBalance } = money;
    if (coins.length === 0 && addressBalance === 0n) return undefined;
    const budget = trialBudgetAt(terms.gasPrice);
    const trial = await this.chain.simulate(
      await buildSweep(balance, coins, budget, terms, addressBalance > 0n),
    );
    return { ...money, trial };
  }

  private async readMoney({ asset, depositAddress }: TransferItem): Promise<Money> {
    const coinType = coinTypeOf(asset);
    const [coins, addressBalance] = await Promise.all([
      this.chain.listCoins(depositAddress, coinType, MOST_COINS),
      this.chain.readAddressBalance(depositAddress, coinType),
    ]);
    return { coins, addressBalance: addressBalance > LEFT_BY_THE_CONTRACT ? addressBalance : 0n };
  }

  async prepareTx(
    items: readonly SuiPreparedBalance[],
    context: SuiContext,
  ): Promise<PreparedTx> {
    const first = items[0];
    if (first === undefined) throw new Error('Sui sweep requires at least one prepared item');
    if (items.some((item) => item.registryId !== first.registryId)) {
      throw new Error('Cannot mix multiple Sui registries in one sweep transaction');
    }
    const terms = this.termsFor(context.baseTerms, first.registry);
    const entries = items.map(({ item: balance, depositCoins: coins, includeBalance }) => ({
      balance,
      coins,
      includeBalance,
    }));

    if (items.length === 1) {
      const feeCap = first.feeCap;
      const transaction = await buildSweepBatch(entries, feeCap, terms);
      return {
        feeCap,
        sign: () => this.signTransaction(transaction, items, feeCap, terms, first.registry.index),
      };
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
    return {
      feeCap,
      sign: () => this.signTransaction(transaction, items, feeCap, terms, first.registry.index),
    };
  }

  private async signTransaction(
    transaction: Uint8Array,
    items: readonly SuiPreparedBalance[],
    feeCap: bigint,
    terms: SweepTerms,
    registryIndex: number,
  ): Promise<SignedTx> {
    const signature = await this.options.signing.signSweep(suiSigningDriver, {
      network: this.network,
      paymentIds: items.map(({ item: { idBytes } }) => encodeId(idBytes)),
      registryIndex,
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
  const { error, isConflict, isCancelledForCongestion } = execution;
  if (error === null) return { txHash, succeeded: true };
  const failed = { txHash, succeeded: false };
  if (isConflict) {
    return { ...failed, revertReason: CONFLICT_REASON, revertCategory: 'item_changed' };
  }
  if (isCancelledForCongestion) {
    return { ...failed, revertReason: CONGESTION_REASON, revertCategory: 'chain_busy' };
  }
  return { ...failed, revertReason: `The transaction failed: ${error}` };
}
