import { setTimeout as sleep } from 'node:timers/promises';
import type { OperatorTxEntity } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import type {
  AccountState,
  BroadcastOutcome,
  ItemKey,
  PreparedItem,
  PreparedTx,
  TransferItem,
  TxAdapter,
} from './adapter.js';
import { planBatches } from './batch-planner.js';
import type { SweepEconomics } from './economics.js';
import {
  cannotPay,
  errorMessageOf,
  isQuarantinablePolicyError,
  isSystemicError,
} from './error-policy.js';
import { inspectBalances } from './inspection.js';
import type { CanSign } from './reconciler.js';
import { SpendBudget, type BudgetReservation } from './spend-budget.js';
import { inclusionOf, type SweepStore } from './sweep-store.js';

const CONTROLLED_RESEND_ATTEMPTS = 2;
const CONTROLLED_RESEND_DELAY_MS = 100;

export interface BatchExecutionResult {
  readonly status: 'settled' | 'pending' | 'already_swept' | 'bisected' | 'quarantined' | 'skipped';
  readonly txHash?: string;
}

export type SubmitOutcome =
  | { readonly kind: 'done'; readonly result: BatchExecutionResult }
  | { readonly kind: 'in_flight'; readonly stored: OperatorTxEntity };

export interface SubmitterOptions {
  readonly network: string;
  readonly adapter: TxAdapter;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly anchors: readonly Buffer[];
  readonly logger: StructuredLogger;
  readonly batchSize: number;
  readonly inspectionTimeoutMs?: number | undefined;
}

export class BatchSubmitter {
  private readonly budget = new SpendBudget();

  constructor(private readonly options: SubmitterOptions) {}

  invalidateBudget(): void {
    this.budget.invalidate();
  }

  async submitKeys(
    wallet: string,
    keys: readonly ItemKey[],
    canSign: CanSign,
    signal?: AbortSignal,
  ): Promise<SubmitOutcome> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const thresholds = await economics.readThresholds();
    const balances = await store.listByKeys(keys, thresholds, anchors);
    if (balances.length === 0) {
      return { kind: 'done', result: { status: 'already_swept' } };
    }

    const load = await store.readInFlightLoad(wallet);
    const context = await adapter.getAccountState(wallet, load.feeCaps, load.count, balances);
    let contextReleased = false;
    const releaseContext = (): void => {
      if (contextReleased) return;
      contextReleased = true;
      adapter.releaseAccountState?.(context);
    };

    try {
      if (
        context.reorgFromNonce !== undefined &&
        (await store.reopen(wallet, context.reorgFromNonce))
      ) {
        releaseContext();
        throw new Error('Chain reorg detected; reopening dropped transactions');
      }

      const inspection = await inspectBalances(balances, context, {
        network,
        adapter,
        economics,
        logger,
        ...(this.options.inspectionTimeoutMs !== undefined && {
          totalTimeoutMs: this.options.inspectionTimeoutMs,
        }),
      });
      await store.fail(inspection.failures);
      await store.postpone(inspection.postponed);
      if (inspection.ready.length === 0) {
        releaseContext();
        return { kind: 'done', result: { status: 'already_swept' } };
      }

      const effectiveBatchSize = Math.min(
        this.options.batchSize,
        adapter.capabilities.maxBatchSize,
      );
      const [first, ...overflow] = planBatches(inspection.ready, {
        maxBatchSize: effectiveBatchSize,
        maxBatchWeight: adapter.capabilities.maxBatchWeight,
      });
      if (overflow.length > 0) {
        await store.moveToBack(overflow.flat().map(({ item }) => item));
      }
      if (first === undefined) {
        releaseContext();
        return { kind: 'done', result: { status: 'already_swept' } };
      }

      return await this.signPersistAndBroadcast(
        wallet,
        first,
        context,
        canSign,
        releaseContext,
        signal,
      );
    } catch (error) {
      releaseContext();
      throw error;
    }
  }

  async submitPrepared(
    wallet: string,
    items: readonly PreparedItem[],
    context: AccountState,
    canSign: CanSign,
  ): Promise<void> {
    const { adapter } = this.options;
    const balances = items.map(({ item }) => item);
    if (!canSign()) return;

    let preparedTx: PreparedTx;
    try {
      preparedTx = await adapter.prepareTx(items, context);
    } catch (error) {
      const handled = await this.handlePerBatchFailure(balances, error);
      if (handled !== null) return;
      throw error;
    }

    if (preparedTx.feeCap > context.spendableNative) throw cannotPay(wallet);
    await this.submitPreparedTx(items, preparedTx, canSign);
  }

  async submitPreparedTx(
    items: readonly PreparedItem[],
    preparedTx: PreparedTx,
    canSign: CanSign,
  ): Promise<void> {
    const { store } = this.options;
    const balances = items.map(({ item }) => item);
    if (!canSign()) return;

    let signed;
    try {
      signed = await preparedTx.sign();
    } catch (error) {
      const handled = await this.handlePerBatchFailure(balances, error);
      if (handled !== null) return;
      throw error;
    }

    if (!canSign()) return;

    const stored = await store.reserve(
      {
        signerAddress: signed.signerAddress,
        nonce: signed.nonce ?? null,
        rawTx: signed.rawTx,
        txHash: signed.txHash,
        feeCap: signed.feeCap.toString(10),
        validUntil: signed.validUntil ?? null,
      },
      balances,
    );
    await this.broadcastAndApply(stored, balances, false);
  }

  async handlePerBatchFailure(
    balances: readonly TransferItem[],
    error: unknown,
  ): Promise<BatchExecutionResult | null> {
    const { store, logger, network } = this.options;
    if (isSystemicError(error)) return null;

    const reason = errorMessageOf(error);
    if (isQuarantinablePolicyError(error)) {
      if (balances.length > 1) {
        await store.markBisect(balances, reason);
        return { status: 'bisected' };
      }
      await store.quarantine(balances.map(({ digest, asset }) => ({ digest, asset, reason })));
      return { status: 'quarantined' };
    }

    if (balances.length > 1) {
      await store.markBisect(balances, reason);
      return { status: 'bisected' };
    }

    logger.warn('sweep_item_failed', {
      network,
      digest: balances[0]?.digest.toString('hex'),
      asset: balances[0]?.asset,
      error,
    });
    await store.fail(balances.map(({ digest, asset }) => ({ digest, asset, reason })));
    return { status: 'quarantined' };
  }

  private async signPersistAndBroadcast(
    wallet: string,
    items: readonly PreparedItem[],
    context: AccountState,
    canSign: CanSign,
    releaseContext: () => void,
    signal?: AbortSignal,
  ): Promise<SubmitOutcome> {
    const { adapter, store, logger, network } = this.options;
    const balances = items.map(({ item }) => item);

    if (!canSign() || signal?.aborted) {
      releaseContext();
      return { kind: 'done', result: { status: 'skipped' } };
    }

    let preparedTx: PreparedTx;
    try {
      preparedTx = await adapter.prepareTx(items, context);
    } catch (error) {
      const handled = await this.handlePerBatchFailure(balances, error);
      releaseContext();
      if (handled !== null) return { kind: 'done', result: handled };
      throw error;
    }

    const feeCap = preparedTx.feeCap;
    if (!canSign() || signal?.aborted) {
      releaseContext();
      return { kind: 'done', result: { status: 'skipped' } };
    }

    let reservation: BudgetReservation | undefined;
    if (adapter.capabilities.accountModel === 'expiry') {
      reservation = await this.budget.reserve(
        wallet,
        feeCap,
        context.spendableNative,
        context.singleTxOnly === true
          ? undefined
          : async () => {
              const freshLoad = await store.readInFlightLoad(wallet);
              const freshCtx = await adapter.getAccountState(
                wallet,
                freshLoad.feeCaps,
                freshLoad.count,
                balances,
              );
              adapter.releaseAccountState?.(freshCtx);
              return freshCtx.spendableNative;
            },
      );
    } else if (feeCap > context.spendableNative) {
      releaseContext();
      throw cannotPay(wallet);
    }

    try {
      if (!canSign() || signal?.aborted) {
        reservation?.abort();
        releaseContext();
        return { kind: 'done', result: { status: 'skipped' } };
      }

      let signed;
      try {
        signed = await preparedTx.sign();
      } catch (error) {
        reservation?.abort();
        const handled = await this.handlePerBatchFailure(balances, error);
        if (handled !== null) {
          releaseContext();
          return { kind: 'done', result: handled };
        }
        throw error;
      }

      if (!canSign() || signal?.aborted) {
        reservation?.abort();
        releaseContext();
        return { kind: 'done', result: { status: 'skipped' } };
      }

      // Stored before any node sees it, so that a crash cannot lose a transaction that gets mined.
      const stored = await store.reserve(
        {
          signerAddress: signed.signerAddress,
          nonce: signed.nonce ?? null,
          rawTx: signed.rawTx,
          txHash: signed.txHash,
          feeCap: signed.feeCap.toString(10),
          validUntil: signed.validUntil ?? null,
        },
        balances,
      );
      reservation?.persisted();

      const outcome = await this.broadcastAndApply(stored, balances, true);
      releaseContext();
      if (context.singleTxOnly === true) {
        // It changed what the wallet can spend, which the cached budget does not know.
        this.budget.invalidate();
      }
      return outcome;
    } catch (error) {
      reservation?.abort();
      releaseContext();
      if (error instanceof Error && error.name === 'InsufficientFundsError') {
        logger.warn('sweeper_wallet_low', { network, wallet, required: feeCap.toString(10) });
      }
      throw error;
    }
  }

  private async broadcastAndApply(
    stored: OperatorTxEntity,
    balances: readonly ItemKey[],
    allowControlledResend: boolean,
  ): Promise<SubmitOutcome> {
    const { adapter, store, logger, network } = this.options;
    const outcome = await this.broadcastWithControlledResend(
      stored.rawTx,
      stored.txHash,
      allowControlledResend ? CONTROLLED_RESEND_ATTEMPTS : 1,
    );

    if (outcome.kind === 'finalized') {
      await store.settle([stored], inclusionOf(outcome.outcome));
      return { kind: 'done', result: { status: 'settled', txHash: stored.txHash } };
    }
    if (outcome.kind === 'accepted') {
      await store.recordBroadcast(stored);
      return { kind: 'in_flight', stored };
    }
    if (outcome.kind === 'unclear') {
      logger.warn('sweep_not_accepted', {
        network,
        tx_hash: stored.txHash,
        nonce: stored.nonce,
        reason: outcome.reason,
      });
      return { kind: 'in_flight', stored };
    }

    if (outcome.category === 'nonce_stale') {
      await store.expire([stored], outcome.reason, 0);
      throw new Error(`Nonce stale for ${stored.txHash}: ${outcome.reason}`);
    }
    if (outcome.category === 'nonce_ahead') {
      // The node lacks the transaction before this one, so nothing is wrong with the batch.
      logger.warn('sweep_nonce_ahead', {
        network,
        tx_hash: stored.txHash,
        nonce: stored.nonce,
        reason: outcome.reason,
      });
      return { kind: 'in_flight', stored };
    }
    if (outcome.category === 'insufficient_funds') {
      this.budget.invalidate();
      await store.expire([stored], outcome.reason, 0);
      throw cannotPay(stored.signerAddress);
    }
    if (outcome.category === 'permanent') {
      await store.expireWithBackoff([stored], outcome.reason);
      return { kind: 'done', result: { status: 'quarantined' } };
    }
    if (outcome.category === 'precondition_failed') {
      const verified = await adapter.getTransactionStatus(
        [stored],
        await store.listClaimed([stored]),
        stored.signerAddress,
      );
      if (verified.kind === 'mined') {
        await store.settle([stored], inclusionOf(verified.outcome));
        return { kind: 'done', result: { status: 'settled', txHash: stored.txHash } };
      }
      await store.expireWithBackoff([stored], outcome.reason);
      return { kind: 'done', result: { status: 'bisected' } };
    }

    if (adapter.capabilities.synchronousFinality && balances.length === 1) {
      await store.expireWithBackoff([stored], outcome.reason);
    } else {
      await store.expireForBisection([stored], outcome.reason);
    }
    return { kind: 'done', result: { status: 'bisected' } };
  }

  /** Safe to repeat, because the chain runs the same signed bytes at most once. */
  private async broadcastWithControlledResend(
    rawTx: Buffer,
    txHash: string,
    maxAttempts: number,
  ): Promise<BroadcastOutcome> {
    const { adapter } = this.options;
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await adapter.broadcast(rawTx, txHash);
      if (outcome.kind !== 'unclear' || attempt >= maxAttempts) {
        return outcome;
      }
      await sleep(CONTROLLED_RESEND_DELAY_MS * attempt);
    }
  }
}
