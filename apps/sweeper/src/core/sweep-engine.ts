import type { StructuredLogger } from '@app/domain';
import type { BalanceKey, BlockchainSweepAdapter, DueBalance } from './adapter.js';
import { planBatches } from './batch-planner.js';
import type { SweepEconomics } from './economics.js';
import { cannotPay, errorMessageOf, isSystemicError } from './error-policy.js';
import { inspectBalances } from './inspection.js';
import { InFlightReconciler, sameAddress, type CanSign } from './reconciler.js';
import { BatchSubmitter, type BatchExecutionResult } from './submitter.js';
import type { SweepStore } from './sweep-store.js';

export type { CanSign } from './reconciler.js';
export type { BatchExecutionResult } from './submitter.js';

const DEFAULT_RUN_LIMIT = 200;

export class UnrecoverableBatchError extends Error {
  override readonly name = 'UnrecoverableBatchError';
}

export interface SweepEngineOptions {
  readonly network: string;
  readonly adapter: BlockchainSweepAdapter;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly anchors: readonly Buffer[];
  readonly logger: StructuredLogger;
  /** Maximum balances per batch (further bounded by `adapter.capabilities.maxBatchSize`). */
  readonly batchSize?: number | undefined;
  /** Maximum due balances pulled per scheduler run. */
  readonly runLimit?: number | undefined;
  readonly raiseFeeAfterMs?: number | undefined;
  readonly staleBumpAfterMs?: number | undefined;
  readonly cancelAfterMs?: number | undefined;
  readonly maxBumpRefusals?: number | undefined;
  readonly inFlightPollMs?: number | undefined;
  readonly watchTimeoutMs?: number | undefined;
  readonly inspectionTimeoutMs?: number | undefined;
}

export interface PlannedRun {
  readonly batches: readonly BalanceKey[][];
  readonly hasInFlight: boolean;
}

export interface ExecuteBatchOptions {
  /** When true (BullMQ child workers), polls in-flight tx to terminal state (bounded by `watchTimeoutMs`). */
  readonly followToTerminal?: boolean;
  /** Abort signal (e.g. worker shutdown) to exit polling cleanly without cancelling the tx. */
  readonly signal?: AbortSignal;
}

/**
 * 100% chain-agnostic sweeping orchestrator.
 *
 * Composes three small, single-responsibility core modules:
 * - `SweepStore`: Postgres queue, fair 80/20 selection, claims, bisection, quarantine.
 * - `InFlightReconciler`: on-chain status tracking, stuck-tx escalation & cancel, bounded watch.
 * - `BatchSubmitter`: single-pass inspection, microsecond budget reservation, persist-before-broadcast.
 */
export class SweepEngine {
  private readonly reconciler: InFlightReconciler;
  private readonly submitter: BatchSubmitter;
  private readonly batchSize: number;
  private readonly runLimit: number;
  private readonly inspectionTimeoutMs: number | undefined;

  constructor(private readonly options: SweepEngineOptions) {
    this.batchSize = options.batchSize ?? 20;
    this.runLimit = options.runLimit ?? DEFAULT_RUN_LIMIT;
    this.inspectionTimeoutMs = options.inspectionTimeoutMs;

    this.reconciler = new InFlightReconciler({
      network: options.network,
      adapter: options.adapter,
      store: options.store,
      logger: options.logger,
      raiseFeeAfterMs: options.raiseFeeAfterMs,
      staleBumpAfterMs: options.staleBumpAfterMs,
      cancelAfterMs: options.cancelAfterMs,
      maxBumpRefusals: options.maxBumpRefusals,
      inFlightPollMs: options.inFlightPollMs,
      watchTimeoutMs: options.watchTimeoutMs,
    });

    this.submitter = new BatchSubmitter({
      network: options.network,
      adapter: options.adapter,
      store: options.store,
      economics: options.economics,
      anchors: options.anchors,
      logger: options.logger,
      batchSize: this.batchSize,
      inspectionTimeoutMs: options.inspectionTimeoutMs,
    });
  }

  get capabilities() {
    return this.options.adapter.capabilities;
  }

  /**
   * Fast, pure-Postgres run planning (zero wasted double-simulation!):
   * reconciles orphaned in-flight txs, pulls up to `runLimit` fair 80/20 due balances,
   * and slices them into child batch key groups respecting each balance's `maxBatchSize` cap.
   */
  async planRun(canSign: CanSign): Promise<PlannedRun> {
    const { adapter, store, economics, anchors } = this.options;
    const wallet = await adapter.getOperatorAddress();
    const stillInFlight = await this.reconciler.reconcileWalletInFlight(wallet, canSign);
    if (adapter.capabilities.accountModel === 'nonce' && stillInFlight) {
      return { batches: [], hasInFlight: true };
    }
    if (!canSign()) return { batches: [], hasInFlight: stillInFlight };

    const thresholds = await economics.readThresholds();
    const due = await store.listDue({ thresholds, anchors, limit: this.runLimit });
    if (due.length === 0) return { batches: [], hasInFlight: stillInFlight };

    const effectiveBatchSize = Math.min(this.batchSize, adapter.capabilities.maxBatchSize);
    const batches = sliceDueIntoBatches(due, effectiveBatchSize);
    return { batches, hasInFlight: stillInFlight };
  }

  /**
   * Executes one planned batch (called by a BullMQ child job or directly in tests).
   */
  async executeBatch(
    keys: readonly BalanceKey[],
    canSign: CanSign,
    options: ExecuteBatchOptions = {},
  ): Promise<BatchExecutionResult> {
    const { adapter } = this.options;
    const { followToTerminal = false, signal } = options;
    const wallet = await adapter.getOperatorAddress();

    const prior = await this.guardPriorInFlight(wallet, keys, canSign, followToTerminal, signal);
    if (prior !== null) return prior;
    if (!canSign() || signal?.aborted) return { status: 'skipped' };

    const outcome = await this.submitter.submitKeys(wallet, keys, canSign, signal);
    if (outcome.kind === 'done') return outcome.result;

    if (!followToTerminal) {
      return { status: 'pending', txHash: outcome.stored.txHash };
    }
    return this.reconciler.followTxToTerminal(wallet, outcome.stored, canSign, signal);
  }

  /**
   * Deterministic single-pass execution helper (used by unit & fork tests via `NetworkSweeper.runPassOnce`).
   */
  async runPassOnce(canSign: CanSign): Promise<void> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const wallet = await adapter.getOperatorAddress();
    const stillInFlight = await this.reconciler.reconcileWalletInFlight(wallet, canSign);
    if (adapter.capabilities.accountModel === 'nonce' && stillInFlight) return;
    if (!canSign()) return;

    const thresholds = await economics.readThresholds();
    const limit =
      adapter.capabilities.accountModel === 'nonce'
        ? Math.min(this.runLimit, 50)
        : Math.max(0, 50 - (await store.readInFlightLoad(wallet)).count);
    if (limit === 0) return;

    const due = await store.listDue({ thresholds, anchors, limit });
    if (due.length === 0) return;

    const load = await store.readInFlightLoad(wallet);
    const context = await adapter.readContext(wallet, load.feeCaps, load.count, due);
    try {
      if (
        context.reorgFromNonce !== undefined &&
        (await store.reopen(wallet, context.reorgFromNonce))
      ) {
        return;
      }

      const inspection = await inspectBalances(due, context, {
        network,
        adapter,
        economics,
        logger,
        ...(this.inspectionTimeoutMs !== undefined && { totalTimeoutMs: this.inspectionTimeoutMs }),
      });
      await store.fail(inspection.failures);
      await store.postpone(inspection.postponed);
      if (inspection.ready.length === 0) return;

      const effectiveBatchSize = Math.min(this.batchSize, adapter.capabilities.maxBatchSize);
      const batches = planBatches(inspection.ready, {
        maxBatchSize: effectiveBatchSize,
        maxBatchWeight: adapter.capabilities.maxBatchWeight,
      });

      if (adapter.capabilities.accountModel === 'nonce') {
        const [first, ...rest] = batches;
        if (rest.length > 0) {
          await store.moveToBack(rest.flat().map(({ balance }) => balance));
        }
        if (first === undefined) return;
        await this.submitter.submitPrepared(wallet, first, context, canSign);
        return;
      }

      let remainingSpendable = context.spendableNative;
      let submitted = 0;
      let skippedForFunds = 0;
      const toRun = context.singleSweepOnly === true ? batches.slice(0, 1) : batches;

      for (const batch of toRun) {
        if (!canSign()) break;
        const batchCost = batch.reduce((sum, item) => sum + item.maxFeeNative, 0n);
        if (batchCost > remainingSpendable) {
          skippedForFunds += 1;
          continue;
        }
        remainingSpendable -= batchCost;
        try {
          await this.submitter.submitPrepared(wallet, batch, context, canSign);
          submitted += 1;
        } catch (error) {
          if (isSystemicError(error)) throw error;
          await this.submitter.handlePerBatchFailure(
            batch.map(({ balance }) => balance),
            error,
          );
        }
      }

      if (skippedForFunds > 0) {
        if (submitted === 0) throw cannotPay(wallet);
        logger.warn('sweeper_wallet_low', {
          network,
          wallet,
          skipped: skippedForFunds,
          submitted,
        });
      }
    } finally {
      adapter.releaseContext?.(context);
    }
  }

  /** Reconciles all in-flight transactions for the network. */
  reconcileWalletInFlight(wallet: string, canSign: CanSign): Promise<boolean> {
    return this.reconciler.reconcileWalletInFlight(wallet, canSign);
  }

  /** Called when a BullMQ child batch exhausts all attempts (default 5): back off and move on. */
  async handleBatchExhausted(keys: readonly BalanceKey[], error: unknown): Promise<void> {
    const { store, logger, network } = this.options;
    const reason = errorMessageOf(error);
    this.submitter.invalidateBudget();
    await store.recordBatchExhausted(keys, reason);
    logger.warn('sweep_batch_given_up', {
      network,
      balances: keys.length,
      reason,
    });
  }

  private async guardPriorInFlight(
    wallet: string,
    keys: readonly BalanceKey[],
    canSign: CanSign,
    followToTerminal: boolean,
    signal?: AbortSignal,
  ): Promise<BatchExecutionResult | null> {
    const { adapter, store } = this.options;
    if (adapter.capabilities.accountModel === 'nonce') {
      const stillInFlight = await this.reconciler.reconcileWalletInFlight(wallet, canSign);
      if (!stillInFlight) return null;
      if (!followToTerminal) return { status: 'pending' };
      const active = (await store.listInFlight()).filter((tx) =>
        sameAddress(tx.signerAddress, wallet),
      );
      const head = active[0];
      if (head === undefined) return null;
      const watched = await this.reconciler.followTxToTerminal(wallet, head, canSign, signal);
      // If the prior tx is still stuck after the bounded watch window, throw so this child retries
      // rather than double-signing on a blocked nonce.
      if (watched.status === 'pending') {
        throw new Error(`Prior transaction ${head.txHash} (nonce ${head.nonce ?? '?'}) still pending`);
      }
      return null;
    }

    const existing = await store.findInFlightForKeys(keys);
    if (existing.length === 0) return null;
    const head = existing[0];
    if (head === undefined) return null;
    const stillWaiting = await this.reconciler.reconcileGroup(
      head.signerAddress,
      existing,
      0n,
      () => sameAddress(head.signerAddress, wallet) && canSign(),
    );
    if (!stillWaiting) return { status: 'settled', txHash: head.txHash };
    if (!followToTerminal) return { status: 'pending', txHash: head.txHash };
    return this.reconciler.followTxToTerminal(wallet, head, canSign, signal);
  }
}

/**
 * Pure Postgres-level batch slicing respecting per-balance bisection caps (`maxBatchSize`):
 * - `maxBatchSize === 1` balances are isolated into solo batches so they never shrink healthy batches.
 * - Healthy balances pack up to `effectiveBatchSize` (20 on EVM, 1 on Solana/Sui).
 */
function sliceDueIntoBatches(
  due: readonly DueBalance[],
  effectiveBatchSize: number,
): BalanceKey[][] {
  if (effectiveBatchSize <= 1) {
    return due.map(({ digest, asset }) => [{ digest, asset }]);
  }

  const solo: DueBalance[] = [];
  const groupable: DueBalance[] = [];
  for (const balance of due) {
    if (balance.maxBatchSize === 1) {
      solo.push(balance);
    } else {
      groupable.push(balance);
    }
  }

  const batches: BalanceKey[][] = [];
  let current: BalanceKey[] = [];
  let currentCap = effectiveBatchSize;

  for (const balance of groupable) {
    const itemCap = Math.min(effectiveBatchSize, balance.maxBatchSize ?? effectiveBatchSize);
    if (current.length > 0 && current.length >= Math.min(currentCap, itemCap)) {
      batches.push(current);
      current = [];
      currentCap = effectiveBatchSize;
    }
    current.push({ digest: balance.digest, asset: balance.asset });
    currentCap = Math.min(currentCap, itemCap);
  }
  if (current.length > 0) batches.push(current);

  for (const balance of solo) {
    batches.push([{ digest: balance.digest, asset: balance.asset }]);
  }
  return batches;
}
