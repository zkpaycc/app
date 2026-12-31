import type { StructuredLogger } from '@app/domain';
import type { ItemKey, TransferItem, TxAdapter } from './adapter.js';
import { partitionForBatching, planBatches } from './batch-planner.js';
import type { SweepEconomics } from './economics.js';
import { cannotPay, errorMessageOf, isSystemicError } from './error-policy.js';
import { inspectBalances } from './inspection.js';
import { InFlightReconciler, sameAddress, type CanSign } from './reconciler.js';
import { BatchSubmitter, type BatchExecutionResult } from './submitter.js';
import type { SweepStore } from './sweep-store.js';

export type { CanSign } from './reconciler.js';
export type { BatchExecutionResult } from './submitter.js';

const DEFAULT_RUN_LIMIT = 200;

export interface SweepEngineOptions {
  readonly network: string;
  readonly adapter: TxAdapter;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly anchors: readonly Buffer[];
  readonly logger: StructuredLogger;
  readonly batchSize?: number | undefined;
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
  readonly batches: readonly ItemKey[][];
  readonly hasInFlight: boolean;
}

export interface ExecuteBatchOptions {
  readonly followToTerminal?: boolean;
  readonly signal?: AbortSignal;
}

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

  async planRun(canSign: CanSign): Promise<PlannedRun> {
    const { adapter, store, economics, anchors } = this.options;
    const wallet = await adapter.getSignerAddress();
    const stillInFlight = await this.reconciler.reconcileWalletInFlight(wallet, canSign);
    if (adapter.capabilities.accountModel === 'nonce' && stillInFlight) {
      return { batches: [], hasInFlight: true };
    }
    if (!canSign()) return { batches: [], hasInFlight: stillInFlight };

    const thresholds = await economics.readThresholds();
    const due = await store.listDue({ thresholds, anchors, limit: this.runLimit });
    if (due.length === 0) return { batches: [], hasInFlight: stillInFlight };

    const effectiveBatchSize = Math.min(this.batchSize, adapter.capabilities.maxBatchSize);
    const batches = partitionForBatching(due, (item) => item, {
      maxBatchSize: effectiveBatchSize,
      groupKey: adapter.batchGroupKey?.bind(adapter),
    }).flatMap((tier) => sliceDueIntoBatches(tier, effectiveBatchSize));
    return { batches, hasInFlight: stillInFlight };
  }

  async executeBatch(
    keys: readonly ItemKey[],
    canSign: CanSign,
    options: ExecuteBatchOptions = {},
  ): Promise<BatchExecutionResult> {
    const { adapter } = this.options;
    const { followToTerminal = false, signal } = options;
    const wallet = await adapter.getSignerAddress();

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

  async runPassOnce(canSign: CanSign): Promise<void> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const wallet = await adapter.getSignerAddress();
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
    const context = await adapter.getAccountState(wallet, load.feeCaps, load.count, due);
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
      const batches = partitionForBatching(inspection.ready, ({ item }) => item, {
        maxBatchSize: effectiveBatchSize,
        groupKey: adapter.batchGroupKey?.bind(adapter),
      }).flatMap((tier) =>
        planBatches(tier, {
          maxBatchSize: effectiveBatchSize,
          maxBatchWeight: adapter.capabilities.maxBatchWeight,
        }),
      );

      if (adapter.capabilities.accountModel === 'nonce') {
        const [first, ...rest] = batches;
        if (rest.length > 0) {
          await store.moveToBack(rest.flat().map(({ item }) => item));
        }
        if (first === undefined) return;
        await this.submitter.submitPrepared(wallet, first, context, canSign);
        return;
      }

      let remainingSpendable = context.spendableNative;
      let submitted = 0;
      let skippedForFunds = 0;
      const toRun = context.singleTxOnly === true ? batches.slice(0, 1) : batches;

      for (const batch of toRun) {
        if (!canSign()) break;
        const balances = batch.map(({ item }) => item);
        let preparedTx;
        try {
          preparedTx = await adapter.prepareTx(batch, context);
        } catch (error) {
          if (isSystemicError(error)) throw error;
          await this.submitter.handlePerBatchFailure(balances, error);
          continue;
        }
        if (preparedTx.feeCap > remainingSpendable) {
          skippedForFunds += 1;
          continue;
        }
        remainingSpendable -= preparedTx.feeCap;
        try {
          await this.submitter.submitPreparedTx(batch, preparedTx, canSign);
          submitted += 1;
        } catch (error) {
          if (isSystemicError(error)) throw error;
          await this.submitter.handlePerBatchFailure(balances, error);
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
      adapter.releaseAccountState?.(context);
    }
  }

  reconcileWalletInFlight(wallet: string, canSign: CanSign): Promise<boolean> {
    return this.reconciler.reconcileWalletInFlight(wallet, canSign);
  }

  async handleBatchExhausted(keys: readonly ItemKey[], error: unknown): Promise<void> {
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
    keys: readonly ItemKey[],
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
      // The nonce is still blocked, so the job tries again instead of signing another transaction.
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

function sliceDueIntoBatches(
  due: readonly TransferItem[],
  effectiveBatchSize: number,
): ItemKey[][] {
  if (effectiveBatchSize <= 1) {
    return due.map(({ digest, asset }) => [{ digest, asset }]);
  }

  const batches: ItemKey[][] = [];
  let current: ItemKey[] = [];
  let currentCap = effectiveBatchSize;

  for (const balance of due) {
    if (balance.maxBatchSize === 1) {
      if (current.length > 0) {
        batches.push(current);
        current = [];
        currentCap = effectiveBatchSize;
      }
      batches.push([{ digest: balance.digest, asset: balance.asset }]);
      continue;
    }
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

  return batches;
}
