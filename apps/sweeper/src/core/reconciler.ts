import { setTimeout as sleep } from 'node:timers/promises';
import type { OperatorTxEntity } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import type { BlockchainSweepAdapter, InFlightRecord } from './adapter.js';
import { InsufficientFundsError, isSystemicError } from './error-policy.js';
import { inclusionOf, type SweepStore } from './sweep-store.js';

/** Checked right before every signature so a lost lease or SIGTERM stops new signatures. */
export type CanSign = () => boolean;

const DEFAULT_RAISE_FEE_AFTER_MS = 30_000;
const DEFAULT_STALE_BUMP_AFTER_MS = 90_000;
const DEFAULT_CANCEL_AFTER_MS = 5 * 60_000;
const DEFAULT_MAX_BUMP_REFUSALS = 4;
const DEFAULT_IN_FLIGHT_POLL_MS = 2_000;
/**
 * Bounded per-attempt watch budget so a permanently un-mineable transaction can never pin a
 * BullMQ worker forever; after this budget elapses the child returns or retries cleanly.
 */
const DEFAULT_WATCH_TIMEOUT_MS = 180_000;

export interface ReconcilerOptions {
  readonly network: string;
  readonly adapter: BlockchainSweepAdapter;
  readonly store: SweepStore;
  readonly logger: StructuredLogger;
  readonly raiseFeeAfterMs?: number | undefined;
  readonly staleBumpAfterMs?: number | undefined;
  readonly cancelAfterMs?: number | undefined;
  readonly maxBumpRefusals?: number | undefined;
  readonly inFlightPollMs?: number | undefined;
  readonly watchTimeoutMs?: number | undefined;
}

export interface WatchResult {
  readonly status: 'settled' | 'pending';
  readonly txHash: string;
}

/**
 * Tracks in-flight transactions to terminal state (mined, reverted, replaced, cancelled, expired).
 *
 * Implements stuck-tx recovery for chains that support replacement/cancel (EVM: 30s market bump ->
 * 90s stale forced bump -> escalating replacement steps -> 5m or 4-refusal 21k self-cancel) while
 * staying strictly bounded via `watchTimeoutMs` so no special case ever pins the system.
 */
export class InFlightReconciler {
  private readonly raiseFeeAfterMs: number;
  private readonly staleBumpAfterMs: number;
  private readonly cancelAfterMs: number;
  private readonly maxBumpRefusals: number;
  private readonly inFlightPollMs: number;
  private readonly watchTimeoutMs: number;

  constructor(private readonly options: ReconcilerOptions) {
    this.raiseFeeAfterMs = options.raiseFeeAfterMs ?? DEFAULT_RAISE_FEE_AFTER_MS;
    this.staleBumpAfterMs = options.staleBumpAfterMs ?? DEFAULT_STALE_BUMP_AFTER_MS;
    this.cancelAfterMs = options.cancelAfterMs ?? DEFAULT_CANCEL_AFTER_MS;
    this.maxBumpRefusals = options.maxBumpRefusals ?? DEFAULT_MAX_BUMP_REFUSALS;
    this.inFlightPollMs = options.inFlightPollMs ?? DEFAULT_IN_FLIGHT_POLL_MS;
    this.watchTimeoutMs = options.watchTimeoutMs ?? DEFAULT_WATCH_TIMEOUT_MS;
  }

  /**
   * Reconciles all in-flight transactions for this network.
   * Returns `true` if the active `wallet` still has an unresolved transaction in flight.
   */
  async reconcileWalletInFlight(wallet: string, canSign: CanSign): Promise<boolean> {
    const { store, logger, network } = this.options;
    const inFlight = await store.listInFlight();
    if (inFlight.length === 0) return false;

    const byWallet = groupBy(inFlight, ({ signerAddress }) => signerAddress.toLowerCase());
    let activeWalletHasWaiting = false;

    for (const walletTxs of byWallet.values()) {
      const signer = walletTxs[0]?.signerAddress;
      if (signer === undefined) continue;
      const isCurrentWallet = sameAddress(signer, wallet);
      const groups = groupLogicalTransactions(walletTxs);

      for (let i = 0; i < groups.length; i += 1) {
        const versions = groups[i];
        if (versions === undefined || versions.length === 0) continue;

        const behindFeeCaps = groups
          .slice(i + 1)
          .reduce((sum, later) => sum + highestFeeCap(later), 0n);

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
    }

    return activeWalletHasWaiting;
  }

  /**
   * Polls a single logical transaction until terminal state, shutdown, or `watchTimeoutMs`.
   */
  async followTxToTerminal(
    wallet: string,
    initialTx: OperatorTxEntity,
    canSign: CanSign,
    signal?: AbortSignal,
  ): Promise<WatchResult> {
    const { store, logger, network } = this.options;
    const deadline = Date.now() + this.watchTimeoutMs;

    for (;;) {
      if (signal?.aborted) return { status: 'pending', txHash: initialTx.txHash };
      if (Date.now() >= deadline) {
        logger.warn('sweep_watch_timeout_reached', {
          network,
          tx_hash: initialTx.txHash,
          nonce: initialTx.nonce,
          watch_timeout_ms: this.watchTimeoutMs,
        });
        return { status: 'pending', txHash: initialTx.txHash };
      }

      await sleep(this.inFlightPollMs, undefined, { signal }).catch(() => {});
      if (signal?.aborted) return { status: 'pending', txHash: initialTx.txHash };

      const active = (await store.listInFlight()).filter((tx) => sameLogicalTx(tx, initialTx));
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
        if (!reloaded.some((tx) => sameLogicalTx(tx, initialTx))) {
          return { status: 'settled', txHash: active.at(-1)?.txHash ?? initialTx.txHash };
        }
      }
    }
  }

  /**
   * Reconciles one logical transaction (all active versions sharing a nonce or single id).
   * Returns `true` if still waiting on-chain, `false` if resolved (mined, cancelled, or expired).
   */
  async reconcileGroup(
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

    const latest = versions.at(-1);
    const first = versions[0];
    if (latest === undefined || first === undefined) return false;

    const nowMs = Date.now();
    const totalAgeMs = nowMs - (first.broadcastAt ?? first.createdAt).getTime();
    const sinceLastMs = nowMs - (latest.broadcastAt ?? latest.createdAt).getTime();
    const expiredReplacements =
      latest.nonce !== null
        ? await store.countExpiredReplacements(signer, BigInt(latest.nonce))
        : 0;

    // 1. Self-cancel escape hatch (EVM): unblocks stuck nonce past cancelAfterMs or too many refusals
    const canCancel =
      adapter.capabilities.supportsCancel &&
      adapter.buildCancel !== undefined &&
      latest.purpose !== 'cancel' &&
      canSign();

    if (
      canCancel &&
      (totalAgeMs >= this.cancelAfterMs || expiredReplacements >= this.maxBumpRefusals)
    ) {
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
      await store.expire([replacement], result.reason, 0);
      logger.warn('sweep_replacement_refused', {
        network,
        tx_hash: replacement.txHash,
        nonce: replacement.nonce,
        reason: result.reason,
      });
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
      if (result.category === 'nonce_stale' || result.category === 'nonce_ahead') {
        logger.warn('sweep_resend_nonce_pending', {
          network,
          tx_hash: transaction.txHash,
          nonce: transaction.nonce,
          category: result.category,
          reason: result.reason,
        });
        return;
      }
      if (result.category === 'permanent') {
        await store.expireWithBackoff([transaction], result.reason);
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
}

export function sameAddress(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function sameLogicalTx(a: OperatorTxEntity, b: OperatorTxEntity): boolean {
  if (!sameAddress(a.signerAddress, b.signerAddress)) return false;
  if (a.nonce !== null && b.nonce !== null) return BigInt(a.nonce) === BigInt(b.nonce);
  return a.id === b.id;
}

function groupLogicalTransactions(transactions: readonly OperatorTxEntity[]): OperatorTxEntity[][] {
  const byKey = new Map<string, OperatorTxEntity[]>();
  for (const tx of transactions) {
    const key = tx.nonce !== null ? `nonce:${tx.nonce}` : `id:${tx.id}`;
    const list = byKey.get(key) ?? [];
    list.push(tx);
    byKey.set(key, list);
  }
  return [...byKey.values()].sort((a, b) => {
    const nonceA = a[0]?.nonce;
    const nonceB = b[0]?.nonce;
    if (nonceA !== null && nonceA !== undefined && nonceB !== null && nonceB !== undefined) {
      const diff = BigInt(nonceA) - BigInt(nonceB);
      return diff < 0n ? -1 : diff > 0n ? 1 : 0;
    }
    return (a[0]?.createdAt.getTime() ?? 0) - (b[0]?.createdAt.getTime() ?? 0);
  });
}

function highestFeeCap(versions: readonly InFlightRecord[]): bigint {
  return versions.reduce((max, { feeCap }) => {
    const cap = BigInt(feeCap);
    return cap > max ? cap : max;
  }, 0n);
}

function groupBy<T, K>(items: readonly T[], keyOf: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const key = keyOf(item);
    const group = map.get(key) ?? [];
    group.push(item);
    map.set(key, group);
  }
  return map;
}
