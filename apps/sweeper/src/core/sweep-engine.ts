import { setTimeout as sleep } from 'node:timers/promises';
import type { OperatorTxEntity } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import type {
  BalanceKey,
  BlockchainSweepAdapter,
  BroadcastOutcome,
  DueBalance,
  InFlightRecord,
  PreparedBalance,
  SweepContext,
} from './adapter.js';
import { planBatches } from './batch-planner.js';
import type { SweepEconomics } from './economics.js';
import {
  AsyncMutex,
  InsufficientFundsError,
  cannotPay,
  errorMessageOf,
  isQuarantinablePolicyError,
  isSystemicError,
} from './error-policy.js';
import { inspectBalances } from './inspection.js';
import { inclusionOf, type SweepStore } from './sweep-store.js';

/** Checked right before every signature so a lost lease or SIGTERM stops new signatures. */
export type CanSign = () => boolean;

const DEFAULT_RUN_LIMIT = 200;
const DEFAULT_RAISE_FEE_AFTER_MS = 30_000;
const DEFAULT_STALE_BUMP_AFTER_MS = 90_000;
const DEFAULT_CANCEL_AFTER_MS = 5 * 60_000;
const DEFAULT_MAX_BUMP_REFUSALS = 4;
const DEFAULT_IN_FLIGHT_POLL_MS = 2_000;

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
  readonly inspectionTimeoutMs?: number | undefined;
}

export interface PlannedRun {
  readonly batches: readonly BalanceKey[][];
  readonly hasInFlight: boolean;
}

export interface BatchExecutionResult {
  readonly status: 'settled' | 'pending' | 'already_swept' | 'bisected' | 'quarantined' | 'skipped';
  readonly txHash?: string;
}

export interface ExecuteBatchOptions {
  /** When true (BullMQ child workers), polls in-flight tx to terminal state (mined/expired/cancelled). */
  readonly followToTerminal?: boolean;
  /** Abort signal (e.g. worker shutdown) to exit polling cleanly without cancelling the tx. */
  readonly signal?: AbortSignal;
}

/**
 * 100% chain-agnostic sweeping engine.
 *
 * Owns all business logic: in-flight reconciliation, stuck-tx escalation & self-cancel,
 * fair work selection, bounded inspection, economics checks, batch planning,
 * spendable-balance reservation (`signGate`), crash-safe persist-before-broadcast,
 * and three-tier error isolation.
 */
export class SweepEngine {
  private readonly signGate = new AsyncMutex();
  private readonly batchSize: number;
  private readonly runLimit: number;
  private readonly raiseFeeAfterMs: number;
  private readonly staleBumpAfterMs: number;
  private readonly cancelAfterMs: number;
  private readonly maxBumpRefusals: number;
  private readonly inFlightPollMs: number;
  private readonly inspectionTimeoutMs: number | undefined;

  constructor(private readonly options: SweepEngineOptions) {
    this.batchSize = options.batchSize ?? 20;
    this.runLimit = options.runLimit ?? DEFAULT_RUN_LIMIT;
    this.raiseFeeAfterMs = options.raiseFeeAfterMs ?? DEFAULT_RAISE_FEE_AFTER_MS;
    this.staleBumpAfterMs = options.staleBumpAfterMs ?? DEFAULT_STALE_BUMP_AFTER_MS;
    this.cancelAfterMs = options.cancelAfterMs ?? DEFAULT_CANCEL_AFTER_MS;
    this.maxBumpRefusals = options.maxBumpRefusals ?? DEFAULT_MAX_BUMP_REFUSALS;
    this.inFlightPollMs = options.inFlightPollMs ?? DEFAULT_IN_FLIGHT_POLL_MS;
    this.inspectionTimeoutMs = options.inspectionTimeoutMs;
  }

  get capabilities() {
    return this.options.adapter.capabilities;
  }

  /**
   * Phase A + Planning: reconciles orphaned in-flight transactions, pulls due balances,
   * inspects them with the 15s total budget, checks economics, and returns batches for
   * child jobs to submit.
   */
  async planRun(canSign: CanSign): Promise<PlannedRun> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const wallet = await adapter.getOperatorAddress();
    const stillInFlight = await this.reconcileWalletInFlight(wallet, canSign);
    if (adapter.capabilities.accountModel === 'nonce' && stillInFlight) {
      return { batches: [], hasInFlight: true };
    }
    if (!canSign()) return { batches: [], hasInFlight: stillInFlight };

    const thresholds = await economics.readThresholds();
    const due = await store.listDue({ thresholds, anchors, limit: this.runLimit });
    if (due.length === 0) return { batches: [], hasInFlight: stillInFlight };

    const load = await store.readInFlightLoad(wallet);
    const context = await adapter.readContext(wallet, load.feeCaps, load.count, due);
    if (
      context.reorgFromNonce !== undefined &&
      (await store.reopen(wallet, context.reorgFromNonce))
    ) {
      return { batches: [], hasInFlight: true };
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

    if (inspection.ready.length === 0) return { batches: [], hasInFlight: stillInFlight };

    const effectiveBatchSize = Math.min(this.batchSize, adapter.capabilities.maxBatchSize);
    const planned = planBatches(inspection.ready, {
      maxBatchSize: effectiveBatchSize,
      maxBatchWeight: adapter.capabilities.maxBatchWeight,
    });
    return {
      batches: planned.map((items) =>
        items.map(({ balance: { digest, asset } }) => ({ digest, asset })),
      ),
      hasInFlight: stillInFlight,
    };
  }

  /**
   * Executes one batch (called by a BullMQ child job or directly in tests).
   *
   * - On `'nonce'` chains (`workerConcurrency = 1`): reconciles any prior tx of `wallet` first
   *   so nonce `N` is always clean before signing `N+1`.
   * - On `'expiry'` chains (`workerConcurrency > 1`): adopts only an in-flight tx claiming these
   *   exact `keys` (e.g. after crash/stall), never blocking on unrelated sibling jobs.
   */
  async executeBatch(
    keys: readonly BalanceKey[],
    canSign: CanSign,
    options: ExecuteBatchOptions = {},
  ): Promise<BatchExecutionResult> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const { followToTerminal = false, signal } = options;
    const wallet = await adapter.getOperatorAddress();

    // Step 0: Guard / adopt pre-existing in-flight tx
    const prior = await this.guardPriorInFlight(wallet, keys, canSign, followToTerminal, signal);
    if (prior !== null) return prior;
    if (!canSign() || signal?.aborted) return { status: 'skipped' };

    // Step 1: Reload fresh unclaimed balances for this batch
    const thresholds = await economics.readThresholds();
    const balances = await store.listByKeys(keys, thresholds, anchors);
    if (balances.length === 0) return { status: 'already_swept' };

    // Step 2: Inspect & prepare fresh items outside the signGate mutex (parallel safe!)
    const initialLoad = await store.readInFlightLoad(wallet);
    const initialContext = await adapter.readContext(
      wallet,
      initialLoad.feeCaps,
      initialLoad.count,
      balances,
    );
    if (
      initialContext.reorgFromNonce !== undefined &&
      (await store.reopen(wallet, initialContext.reorgFromNonce))
    ) {
      throw new Error('Chain reorg detected; reopening dropped transactions');
    }

    const inspection = await inspectBalances(balances, initialContext, {
      network,
      adapter,
      economics,
      logger,
      ...(this.inspectionTimeoutMs !== undefined && { totalTimeoutMs: this.inspectionTimeoutMs }),
    });
    await store.fail(inspection.failures);
    await store.postpone(inspection.postponed);
    if (inspection.ready.length === 0) return { status: 'already_swept' };

    // Step 3: Critical section inside signGate (spendable-balance reservation + sign + reserve,
    // and also broadcast when `exclusiveBroadcast` is required e.g. Sui owned-coin consolidation)
    const submission = await this.signAndSubmitBatch(
      wallet,
      inspection.ready,
      canSign,
      signal,
    );
    if (submission.kind === 'done') return submission.result;

    let stored: OperatorTxEntity;
    if (submission.kind === 'in_flight') {
      stored = submission.stored;
    } else {
      // Step 4: Broadcast outside signGate (parallel on Solana/Sui address-balance!)
      stored = submission.stored;
      const broadcastResult = await this.broadcastAndHandle(stored, submission.balances);
      if (broadcastResult.kind === 'done') return broadcastResult.result;
    }

    // Step 5: Follow accepted/unclear tx to terminal state if requested (BullMQ worker mode)
    if (!followToTerminal) {
      return { status: 'pending', txHash: stored.txHash };
    }
    return this.followTxToTerminal(wallet, stored, canSign, signal);
  }

  /**
   * Single-pass execution helper (used by deterministic tests and `NetworkSweeper.runPassOnce()`):
   * reconciles in-flight, plans batches, and submits affordable batches without blocking sleeps.
   */
  async runPassOnce(canSign: CanSign): Promise<void> {
    const { adapter, store, economics, anchors, logger, network } = this.options;
    const wallet = await adapter.getOperatorAddress();
    const stillInFlight = await this.reconcileWalletInFlight(wallet, canSign);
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

    // For nonce chains, submit the first batch and move overflow to back (preserving deterministic pass tests)
    if (adapter.capabilities.accountModel === 'nonce') {
      const [first, ...rest] = batches;
      if (rest.length > 0) {
        await store.moveToBack(rest.flat().map(({ balance }) => balance));
      }
      if (first === undefined) return;
      await this.submitPreparedSinglePass(wallet, first, context, canSign);
      return;
    }

    // For expiry chains (Solana/Sui), submit batches respecting affordability without corrupting budget
    let remainingSpendable = context.spendableNative;
    let submitted = 0;
    let skippedForFunds = 0;
    const exclusive = context.exclusiveBroadcast === true;
    const toRun = exclusive ? batches.slice(0, 1) : batches;

    for (const batch of toRun) {
      if (!canSign()) break;
      const batchCost = batch.reduce((sum, item) => sum + item.maxFeeNative, 0n);
      if (batchCost > remainingSpendable) {
        skippedForFunds += 1;
        continue;
      }
      remainingSpendable -= batchCost;
      try {
        await this.submitPreparedSinglePass(wallet, batch, context, canSign);
        submitted += 1;
      } catch (error) {
        if (isSystemicError(error)) throw error;
        await this.handlePerBatchFailure(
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
        submitted,
        skipped_for_funds: skippedForFunds,
      });
    }
  }

  /** Called when a BullMQ child job exhausts all retries or hits an unrecoverable failure. */
  async handleBatchExhausted(keys: readonly BalanceKey[], error: unknown): Promise<void> {
    const reason = errorMessageOf(error);
    this.options.logger.error('sweep_batch_given_up', {
      network: this.options.network,
      balances: keys.length,
      reason,
    });
    await this.options.store.recordBatchExhausted(keys, reason);
  }

  /** Reconciles all in-flight transactions (including older keys). Returns true if active wallet still has in-flight txs. */
  async reconcileWalletInFlight(wallet: string, canSign: CanSign): Promise<boolean> {
    const { store, logger, network } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return false;

    const groups = groupInFlight(inFlight);
    let activeWalletHasWaiting = false;

    for (const { signer, versions } of groups) {
      const isCurrentWallet = sameAddress(signer, wallet);
      const behindFeeCaps = computeBehindFeeCaps(groups, signer, versions);
      try {
        const stillWaiting = await this.reconcileGroup(
          signer,
          versions,
          behindFeeCaps,
          () => isCurrentWallet && canSign(),
        );
        if (isCurrentWallet && stillWaiting) activeWalletHasWaiting = true;
      } catch (error) {
        if (isSystemicError(error)) throw error;
        logger.warn('sweep_track_in_flight_failed', {
          network,
          signer,
          tx_hash: versions.at(-1)?.txHash,
          error,
        });
        if (isCurrentWallet) activeWalletHasWaiting = true;
      }
    }
    return activeWalletHasWaiting;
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
      const stillInFlight = await this.reconcileWalletInFlight(wallet, canSign);
      if (!stillInFlight) return null;
      if (!followToTerminal) return { status: 'pending' };
      // Follow existing active-wallet tx until resolved so nonce N is guaranteed free
      const active = (await store.listInFlight()).filter((tx) =>
        sameAddress(tx.signerAddress, wallet),
      );
      const head = active[0];
      if (head === undefined) return null;
      await this.followTxToTerminal(wallet, head, canSign, signal);
      return null;
    }

    // Expiry chains (Solana / Sui): adopt only a prior tx claiming these exact keys
    const existing = await store.findInFlightForKeys(keys);
    if (existing.length === 0) return null;
    const head = existing[0];
    if (head === undefined) return null;
    const stillWaiting = await this.reconcileGroup(
      head.signerAddress,
      existing,
      0n,
      () => sameAddress(head.signerAddress, wallet) && canSign(),
    );
    if (!stillWaiting) return { status: 'settled', txHash: head.txHash };
    if (!followToTerminal) return { status: 'pending', txHash: head.txHash };
    return this.followTxToTerminal(wallet, head, canSign, signal);
  }

  private async signAndSubmitBatch(
    wallet: string,
    prepared: readonly PreparedBalance[],
    canSign: CanSign,
    signal?: AbortSignal,
  ): Promise<
    | { readonly kind: 'done'; readonly result: BatchExecutionResult }
    | { readonly kind: 'in_flight'; readonly stored: OperatorTxEntity }
    | {
        readonly kind: 'signed';
        readonly stored: OperatorTxEntity;
        readonly balances: readonly DueBalance[];
      }
  > {
    const { adapter, store, logger, network } = this.options;
    const balances = prepared.map(({ balance }) => balance);

    return this.signGate.run(async () => {
      if (!canSign() || signal?.aborted) {
        return { kind: 'done', result: { status: 'skipped' } };
      }
      const load = await store.readInFlightLoad(wallet);
      const context = await adapter.readContext(wallet, load.feeCaps, load.count, balances);
      if (
        context.reorgFromNonce !== undefined &&
        (await store.reopen(wallet, context.reorgFromNonce))
      ) {
        throw new Error('Chain reorg detected before signing');
      }

      const batchCost = prepared.reduce((sum, item) => sum + item.maxFeeNative, 0n);
      if (batchCost > context.spendableNative) {
        if (load.count > 0) {
          logger.warn('sweeper_wallet_low', { network, wallet, required: batchCost.toString(10) });
        }
        throw cannotPay(wallet);
      }

      let signed;
      try {
        signed = await adapter.buildAndSign(prepared, context);
      } catch (error) {
        const handled = await this.handlePerBatchFailure(balances, error);
        if (handled !== null) return { kind: 'done', result: handled };
        throw error;
      }

      if (signed.feeCap > context.spendableNative) {
        throw cannotPay(wallet);
      }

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

      // Exclusive broadcast (e.g. Sui consolidating owned Coin<SUI> gas into address balance):
      // keep signGate held through broadcast so no sibling worker can equivocate the same coin!
      if (context.exclusiveBroadcast) {
        const result = await this.broadcastAndHandle(stored, balances);
        if (result.kind === 'done') return result;
        return { kind: 'in_flight', stored };
      }

      return { kind: 'signed', stored, balances };
    });
  }

  private async submitPreparedSinglePass(
    wallet: string,
    items: readonly PreparedBalance[],
    context: SweepContext,
    canSign: CanSign,
  ): Promise<void> {
    const { adapter, store } = this.options;
    const balances = items.map(({ balance }) => balance);
    const batchCost = items.reduce((sum, item) => sum + item.maxFeeNative, 0n);
    if (batchCost > context.spendableNative) throw cannotPay(wallet);
    if (!canSign()) return;

    let signed;
    try {
      signed = await adapter.buildAndSign(items, context);
    } catch (error) {
      const handled = await this.handlePerBatchFailure(balances, error);
      if (handled !== null) return;
      throw error;
    }

    if (signed.feeCap > context.spendableNative) throw cannotPay(wallet);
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
    await this.broadcastAndHandle(stored, balances);
  }

  private async broadcastAndHandle(
    stored: OperatorTxEntity,
    balances: readonly BalanceKey[],
  ): Promise<
    | { readonly kind: 'done'; readonly result: BatchExecutionResult }
    | { readonly kind: 'in_flight' }
  > {
    const { adapter, store, logger, network } = this.options;
    const outcome = await adapter.broadcast(stored.rawTx, stored.txHash);
    return this.applyBroadcastOutcome(stored, balances, outcome, logger, network, store);
  }

  private async applyBroadcastOutcome(
    stored: OperatorTxEntity,
    balances: readonly BalanceKey[],
    outcome: BroadcastOutcome,
    logger: StructuredLogger,
    network: string,
    store: SweepStore,
  ): Promise<
    | { readonly kind: 'done'; readonly result: BatchExecutionResult }
    | { readonly kind: 'in_flight' }
  > {
    if (outcome.kind === 'finalized') {
      await store.settle([stored], inclusionOf(outcome.outcome));
      return { kind: 'done', result: { status: 'settled', txHash: stored.txHash } };
    }
    if (outcome.kind === 'accepted') {
      await store.recordBroadcast(stored);
      return { kind: 'in_flight' };
    }
    if (outcome.kind === 'unclear') {
      logger.warn('sweep_not_accepted', {
        network,
        tx_hash: stored.txHash,
        nonce: stored.nonce,
        reason: outcome.reason,
      });
      return { kind: 'in_flight' };
    }

    // Refused at broadcast
    if (outcome.category === 'nonce_stale') {
      await store.expire([stored], outcome.reason, 0);
      throw new Error(`Nonce stale for ${stored.txHash}: ${outcome.reason}`);
    }
    if (outcome.category === 'insufficient_funds') {
      await store.expire([stored], outcome.reason, 0);
      throw cannotPay(stored.signerAddress);
    }
    if (outcome.category === 'precondition_failed') {
      // e.g. Sui FAILED_PRECONDITION — verify via checkInFlight before assuming not executed
      const verified = await this.options.adapter.checkInFlight(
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

    // tx_rejected / replacement_underpriced on a new sweep
    if (balances.length > 1) {
      await store.expireForBisection([stored], outcome.reason);
      return { kind: 'done', result: { status: 'bisected' } };
    }
    if (this.options.adapter.capabilities.synchronousFinality) {
      await store.expireWithBackoff([stored], outcome.reason);
      return { kind: 'done', result: { status: 'bisected' } };
    }
    await store.expireForBisection([stored], outcome.reason);
    return { kind: 'done', result: { status: 'bisected' } };
  }

  private async followTxToTerminal(
    wallet: string,
    initialTx: OperatorTxEntity,
    canSign: CanSign,
    signal?: AbortSignal,
  ): Promise<BatchExecutionResult> {
    const { store } = this.options;
    for (;;) {
      if (signal?.aborted) return { status: 'pending', txHash: initialTx.txHash };
      await sleep(this.inFlightPollMs, undefined, { signal }).catch(() => {});
      if (signal?.aborted) return { status: 'pending', txHash: initialTx.txHash };

      const active = (await store.listInFlight()).filter((tx) =>
        sameLogicalTx(tx, initialTx),
      );
      if (active.length === 0) {
        return { status: 'settled', txHash: initialTx.txHash };
      }

      const stillWaiting = await this.reconcileGroup(
        initialTx.signerAddress,
        active,
        0n,
        () => sameAddress(initialTx.signerAddress, wallet) && canSign(),
      );
      if (!stillWaiting) {
        const reloaded = await store.listInFlight();
        const stillThere = reloaded.some((tx) => sameLogicalTx(tx, initialTx));
        if (!stillThere) {
          // Check if it was cancelled or expired vs mined
          return { status: 'settled', txHash: active.at(-1)?.txHash ?? initialTx.txHash };
        }
      }
    }
  }

  /**
   * Reconciles one logical transaction (all active versions sharing a nonce or single id).
   * Returns `true` if still waiting on-chain, `false` if resolved (mined, cancelled, or expired).
   */
  private async reconcileGroup(
    signer: string,
    versions: readonly InFlightRecord[],
    behindFeeCaps: bigint,
    canSign: CanSign,
  ): Promise<boolean> {
    const { adapter, store, logger, network } = this.options;
    const claimed = await store.listClaimed(versions);
    const status = await adapter.checkInFlight(versions, claimed, signer);

    if (status.kind === 'mined') {
      const mined = versions.find(({ txHash }) => txHash === status.outcome.txHash);
      if (mined?.purpose === 'cancel') {
        await store.settleCancelled(
          versions,
          status.outcome.txHash,
          'The stuck sweep transaction was cancelled',
        );
      } else {
        await store.settle(versions, inclusionOf(status.outcome));
      }
      return false;
    }

    if (status.kind === 'expired') {
      if (status.isLifetimeExpiry) {
        await store.expireAfterLifetime(versions, status.reason);
      } else if (adapter.capabilities.accountModel === 'expiry') {
        await store.expireWithBackoff(versions, status.reason);
      } else {
        await store.expire(versions, status.reason, 0);
      }
      return false;
    }

    if (status.kind === 'reorged') {
      const reopened = await store.reopen(signer, status.fromNonce);
      if (!reopened) {
        const active = await store.listInFlight();
        const hasFromNonce = active.some(
          (tx) =>
            sameAddress(tx.signerAddress, signer) &&
            tx.nonce !== null &&
            BigInt(tx.nonce) === status.fromNonce,
        );
        if (!hasFromNonce) {
          await store.expire(
            versions,
            `No transaction with nonce ${status.fromNonce.toString(10)} is left`,
            0,
          );
          return false;
        }
      }
      return true;
    }

    // Still pending on-chain — apply escalation / cancel / resend policy
    const latest = versions.at(-1);
    const first = versions[0];
    if (latest === undefined || first === undefined) return false;

    const firstAtMs = (first.broadcastAt ?? first.createdAt).getTime();
    const lastAtMs = (latest.broadcastAt ?? latest.createdAt).getTime();
    const nowMs = Date.now();
    const totalAgeMs = nowMs - firstAtMs;
    const sinceLastMs = nowMs - lastAtMs;

    const expiredReplacements =
      latest.nonce !== null
        ? await store.countExpiredReplacements(signer, BigInt(latest.nonce))
        : 0;

    // 1. Self-cancel escape hatch (EVM): unblocks stuck nonce if past cancelAfterMs,
    //    too many replacement refusals, or sweep bump is unaffordable/capped.
    const canCancel =
      adapter.capabilities.supportsCancel &&
      adapter.buildCancel !== undefined &&
      latest.purpose !== 'cancel' &&
      canSign();

    const shouldCancelForAge =
      canCancel && (totalAgeMs >= this.cancelAfterMs || expiredReplacements >= this.maxBumpRefusals);

    if (shouldCancelForAge) {
      const cancelled = await this.tryCancel(
        versions,
        latest,
        signer,
        expiredReplacements,
        behindFeeCaps,
        canSign,
      );
      if (cancelled) return true;
    }

    // 2. Fee-bump replacement (market-driven after 30s, or forced stale bump after 90s)
    const canReplace =
      adapter.capabilities.supportsReplacement &&
      adapter.buildReplacement !== undefined &&
      latest.broadcastAt !== null &&
      sinceLastMs >= this.raiseFeeAfterMs &&
      canSign();

    if (canReplace) {
      const force = sinceLastMs >= this.staleBumpAfterMs;
      if (latest.purpose === 'cancel' && adapter.buildCancel !== undefined) {
        await this.tryCancel(versions, latest, signer, expiredReplacements, behindFeeCaps, canSign);
        return true;
      }
      if (adapter.buildReplacement !== undefined) {
        const paymentIds = await store.listPaymentIds(latest);
        const bumped = await adapter.buildReplacement(versions, paymentIds, {
          wallet: signer,
          force,
          bumpStep: expiredReplacements,
          behindFeeCaps,
          canSign,
        });
        if (bumped.kind === 'signed') {
          const replacement = await store.reserveReplacement(
            {
              signerAddress: bumped.tx.signerAddress,
              nonce: bumped.tx.nonce ?? null,
              rawTx: bumped.tx.rawTx,
              txHash: bumped.tx.txHash,
              feeCap: bumped.tx.feeCap.toString(10),
              validUntil: bumped.tx.validUntil ?? null,
            },
            latest,
            'sweep',
          );
          await this.resendReplacementOrOriginal(replacement, latest, logger, network);
          return true;
        }
        if (bumped.kind === 'cannot_bump') {
          // If a sweep batch hit a non-systemic ceiling (e.g. >500 gwei) or reached cancelAfterMs,
          // try cheap 21k self-cancel first; otherwise resend original & propagate systemic error!
          if (canCancel && (!bumped.systemic || totalAgeMs >= this.cancelAfterMs)) {
            const didCancel = await this.tryCancel(
              versions,
              latest,
              signer,
              expiredReplacements,
              behindFeeCaps,
              canSign,
            );
            if (didCancel) return true;
          }
          await this.resendRaw(latest);
          if (bumped.systemic) throw bumped.error ?? new Error(bumped.reason);
          return true;
        }
      }
    }

    // 3. Rebroadcast current bytes if adapter says we should
    if (status.shouldResend) {
      await this.resendRaw(latest);
    }
    return true;
  }

  private async tryCancel(
    versions: readonly InFlightRecord[],
    latest: InFlightRecord,
    signer: string,
    bumpStep: number,
    behindFeeCaps: bigint,
    canSign: CanSign,
  ): Promise<boolean> {
    const { adapter, store, logger, network } = this.options;
    if (adapter.buildCancel === undefined) return false;
    const outcome = await adapter.buildCancel(versions, {
      wallet: signer,
      bumpStep,
      behindFeeCaps,
      canSign,
    });
    if (outcome.kind !== 'signed') {
      logger.warn('sweep_cancel_skipped', {
        network,
        tx_hash: latest.txHash,
        nonce: latest.nonce,
        reason: outcome.reason,
      });
      return false;
    }
    const cancelTx = await store.reserveReplacement(
      {
        signerAddress: outcome.tx.signerAddress,
        nonce: outcome.tx.nonce ?? null,
        rawTx: outcome.tx.rawTx,
        txHash: outcome.tx.txHash,
        feeCap: outcome.tx.feeCap.toString(10),
        validUntil: outcome.tx.validUntil ?? null,
      },
      latest,
      'cancel',
    );
    await this.resendReplacementOrOriginal(cancelTx, latest, logger, network);
    return true;
  }

  private async resendReplacementOrOriginal(
    replacement: OperatorTxEntity,
    original: InFlightRecord,
    logger: StructuredLogger,
    network: string,
  ): Promise<void> {
    const { adapter, store } = this.options;
    const result = await adapter.broadcast(replacement.rawTx, replacement.txHash);
    if (result.kind === 'accepted') {
      await store.recordBroadcast(replacement);
      return;
    }
    if (result.kind === 'finalized') {
      await store.settle([original, replacement], inclusionOf(result.outcome));
      return;
    }
    if (result.kind === 'refused') {
      // Mark ONLY the refused replacement expired (keeps original active, increments expiredReplacements
      // so the next pass automatically escalates the bump step instead of looping on the same fee!).
      await store.expire([replacement], result.reason, 0);
      logger.warn('sweep_replacement_refused', {
        network,
        tx_hash: replacement.txHash,
        nonce: replacement.nonce,
        reason: result.reason,
      });
      // Still keep the original alive in mempool
      await this.resendRaw(original);
      return;
    }
    logger.warn('sweep_not_accepted', {
      network,
      tx_hash: replacement.txHash,
      nonce: replacement.nonce,
      reason: result.reason,
    });
  }

  private async resendRaw(transaction: InFlightRecord): Promise<void> {
    const { adapter, store, logger, network } = this.options;
    const result = await adapter.broadcast(transaction.rawTx, transaction.txHash);
    if (result.kind === 'finalized') {
      await store.settle([transaction], inclusionOf(result.outcome));
    } else if (result.kind === 'accepted') {
      await store.recordBroadcast(transaction);
    } else if (result.kind === 'refused') {
      if (result.category === 'insufficient_funds') {
        await store.expire([transaction], result.reason, 0);
        throw new InsufficientFundsError(
          transaction.signerAddress,
          `The nodes refused ${transaction.txHash}: ${result.reason}`,
        );
      }
      if (result.category === 'nonce_stale') {
        // Wait for checkInFlight / finalNonce on next pass rather than prematurely dropping
        logger.warn('sweep_resend_nonce_stale', {
          network,
          tx_hash: transaction.txHash,
          nonce: transaction.nonce,
          reason: result.reason,
        });
        return;
      }
      if (adapter.capabilities.synchronousFinality) {
        await store.expireWithBackoff([transaction], result.reason);
      } else if (adapter.capabilities.accountModel === 'nonce') {
        await store.expireForBisection([transaction], result.reason);
      }
    } else {
      logger.warn('sweep_not_accepted', {
        network,
        tx_hash: transaction.txHash,
        nonce: transaction.nonce,
        reason: result.reason,
      });
    }
  }

  private async handlePerBatchFailure(
    balances: readonly DueBalance[],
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

    // Other non-systemic per-batch/item error
    logger.warn('sweep_batch_error_isolated', { network, balances: balances.length, error });
    if (balances.length > 1) {
      await store.markBisect(balances, reason);
      return { status: 'bisected' };
    }
    await store.postpone(balances);
    return { status: 'skipped' };
  }
}

interface InFlightGroup {
  readonly signer: string;
  readonly nonce: bigint | null;
  readonly versions: readonly InFlightRecord[];
}

function groupInFlight(inFlight: readonly OperatorTxEntity[]): InFlightGroup[] {
  const byKey = new Map<string, OperatorTxEntity[]>();
  for (const tx of inFlight) {
    const key =
      tx.nonce !== null
        ? `${tx.signerAddress.toLowerCase()}:${tx.nonce}`
        : `${tx.signerAddress.toLowerCase()}:id:${tx.replacesId ?? tx.id}`;
    const list = byKey.get(key);
    if (list === undefined) byKey.set(key, [tx]);
    else list.push(tx);
  }
  return [...byKey.values()].map((versions) => ({
    signer: versions[0]?.signerAddress ?? '',
    nonce: versions[0]?.nonce !== null && versions[0]?.nonce !== undefined ? BigInt(versions[0].nonce) : null,
    versions,
  }));
}

function computeBehindFeeCaps(
  groups: readonly InFlightGroup[],
  signer: string,
  current: readonly InFlightRecord[],
): bigint {
  const currentNonce = current[0]?.nonce;
  if (currentNonce === null || currentNonce === undefined) return 0n;
  const own = BigInt(currentNonce);
  let total = 0n;
  for (const group of groups) {
    if (!sameAddress(group.signer, signer) || group.nonce === null || group.nonce <= own) continue;
    const latest = group.versions.at(-1);
    if (latest !== undefined) total += BigInt(latest.feeCap);
  }
  return total;
}

function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameLogicalTx(a: InFlightRecord, b: InFlightRecord): boolean {
  if (a.id === b.id || a.replacesId === b.id || b.replacesId === a.id) return true;
  return (
    a.nonce !== null &&
    b.nonce !== null &&
    a.nonce === b.nonce &&
    sameAddress(a.signerAddress, b.signerAddress)
  );
}
