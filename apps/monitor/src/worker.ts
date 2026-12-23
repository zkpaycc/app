import {
  applyTransition,
  getMonitorCursorCache,
  getMonitorRingBlock,
} from '@app/db';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import type {
  BlockHeader,
  BlockRef,
  FamilyAdapter,
  ScannedBlock,
  WatchSet,
} from './families/adapter.js';
import {
  acquireOrRenewMonitorLease,
  applyFinalizedSweepFacts,
  assertLeaseFence,
  confirmUpToFinalHead,
  ingestCanonicalBlock,
  recordFailedBlock,
  releaseMonitorLease,
  rewindReorgToAncestor,
  upsertCandidateTransfer,
  type MonitorLease,
} from './store.js';

export interface MonitorWorkerMetrics {
  tipLagBlocks: number;
  finalLagBlocks: number;
  reorgCount: number;
  reorgTooDeep: boolean;
  blocksIngested: number;
  blocksFailed: number;
  transfersDetected: number;
  transfersConfirmed: number;
  settlementsRecorded: number;
  nullBlockRetries: number;
}

export interface BlockFollowerWorkerOptions {
  readonly adapter: FamilyAdapter;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly watch: WatchSet;
  readonly registry: RegistryClient;
  readonly holderId: string;
  readonly reorgWindow?: number;
  readonly pollIntervalMs?: number;
  /**
   * Minimum interval between `tag`-based `finalHead()` RPC calls (ms).
   * `depth` and `checkpoint` chains compute finality locally with 0 RPC calls regardless.
   * Defaults to `0` (always fresh in tests; `MonitorModule` sets `15_000` in production).
   */
  readonly finalHeadPollIntervalMs?: number;
  /**
   * How often (in blocks) to checkpoint empty blocks into Postgres `monitor_cursors` (default `1`
   * for deterministic tests; `MonitorModule` sets `25` in production to cut idle WAL by 96%).
   * Blocks containing any transfer/sweep/reorg/failure ALWAYS checkpoint immediately.
   */
  readonly checkpointIntervalBlocks?: number;
  /** Blocks requested per `adapter.fetchWindow()` batch (default `20`). */
  readonly windowSize?: number;
  /**
   * Bounded retries for a single failing block before probing `N+1` to distinguish a poison-pill
   * block from a provider outage (default `5`). Set to `Infinity` to never skip poison blocks.
   */
  readonly maxBlockRetries?: number;
  readonly startBlockNumber?: bigint;
  readonly prefundSenders?: ReadonlySet<string>;
  readonly useLiveStream?: boolean;
  readonly logger?: StructuredLogger;
}

/**
 * Industry-scale single-writer fenced block follower (`MON-01`, `MON-02`, `SWP-05`):
 * - Acquires & renews atomic fenced leases in Redis (30s expiry, renewed every 10s).
 * - Maintains a 64-block reorg ring & live cursor cache in Redis, checkpointing Postgres
 *   `monitor_cursors` immediately on every transfer/sweep/reorg and periodically on empty blocks.
 * - Ingests batched windows (`adapter.fetchWindow`) with 0 redundant finality-pass RPC calls:
 *   unfinalized sweep facts enter unified `transfers (direction='sweep', status='detected')` and
 *   promote atomically to `'confirmed'` at finality alongside incoming deposits.
 * - Walks gaplessly `cursor + 1`, handles reorg unwinds within `reorgWindow`, halts on reorgs
 *   deeper than `reorgWindow` or below finality.
 * - Poison-pill block protection: retries a failing block up to `maxBlockRetries` times across all
 *   providers; if `N+1` is readable (proving healthy providers, not an outage), marks block `N`
 *   failed in the ring, advances cursor past `N`, and keeps moving.
 * - Supports native live streaming (Sui gRPC `SubscribeCheckpoints`, Solana WS `blockSubscribe`)
 *   with automatic gap backfill.
 */
export class BlockFollowerWorker {
  readonly network: string;
  readonly metrics: MonitorWorkerMetrics = {
    tipLagBlocks: 0,
    finalLagBlocks: 0,
    reorgCount: 0,
    reorgTooDeep: false,
    blocksIngested: 0,
    blocksFailed: 0,
    transfersDetected: 0,
    transfersConfirmed: 0,
    settlementsRecorded: 0,
    nullBlockRetries: 0,
  };

  private readonly adapter: FamilyAdapter;
  private readonly ds: DataSource;
  private readonly redis: Redis;
  private readonly watch: WatchSet;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly reorgWindow: number;
  private readonly pollIntervalMs: number;
  private readonly finalHeadPollIntervalMs: number;
  private readonly checkpointIntervalBlocks: number;
  private readonly windowSize: number;
  private readonly maxBlockRetries: number;
  private readonly startBlockNumber: bigint | undefined;
  private readonly prefundSenders: ReadonlySet<string> | undefined;
  private readonly useLiveStream: boolean;
  private readonly logger: StructuredLogger;

  private lease: MonitorLease | null = null;
  private stopped = false;
  private haltedReason: string | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private streamAbort: AbortController | undefined;
  private streamGapOverflow = false;
  private hasSyncedTip = false;
  private stepping = false;

  private lastFinalRef: BlockRef | null = null;
  private lastFinalReadMs = 0;
  private lastStreamFrameMs = 0;
  private blocksSinceCheckpoint = 0;
  private hasUnconfirmedTransfers = true;
  private readonly failedBlockAttempts = new Map<bigint, { count: number; lastError: string }>();

  constructor(options: BlockFollowerWorkerOptions) {
    this.adapter = options.adapter;
    this.network = options.adapter.network;
    this.ds = options.dataSource;
    this.redis = options.redis;
    this.watch = options.watch;
    this.registry = options.registry;
    this.holderId = options.holderId;
    const regNet = options.registry.getNetwork(this.network);
    this.reorgWindow = options.reorgWindow ?? regNet?.finality.reorgWindow ?? 64;
    this.pollIntervalMs = options.pollIntervalMs ?? 4_000;
    this.finalHeadPollIntervalMs = options.finalHeadPollIntervalMs ?? 0;
    this.checkpointIntervalBlocks = Math.max(1, options.checkpointIntervalBlocks ?? 1);
    this.windowSize = Math.max(1, options.windowSize ?? 20);
    this.maxBlockRetries = Math.max(1, options.maxBlockRetries ?? 5);
    this.startBlockNumber = options.startBlockNumber;
    this.prefundSenders = options.prefundSenders;
    this.useLiveStream = options.useLiveStream ?? true;
    this.logger = options.logger ?? createLogger('monitor');
  }

  get isHalted(): boolean {
    return this.haltedReason !== null;
  }

  get haltReason(): string | null {
    return this.haltedReason;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.leaseTimer = setInterval(() => {
      void this.renewLease().catch((err: unknown) => {
        this.logger.warn('monitor_lease_renewal_failed', { network: this.network, error: err });
      });
    }, 10_000);
    this.leaseTimer.unref();

    try {
      await this.stepOnce();
      this.hasSyncedTip = true;
    } catch (err) {
      this.logger.warn('monitor_initial_sync_failed', {
        network: this.network,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    if (this.useLiveStream && this.adapter.subscribeCheckpoints !== undefined) {
      this.startLiveStreamLoop();
    } else {
      this.startPollingLoop();
    }
  }

  private startPollingLoop(): void {
    if (this.loopTimer !== undefined) {
      clearTimeout(this.loopTimer);
      this.loopTimer = undefined;
    }
    let consecutiveStalls = 0;
    const scheduleNext = (delayMs: number): void => {
      if (!this.isActive()) return;
      this.loopTimer = setTimeout(() => {
        void (async () => {
          let nextDelayMs: number;
          try {
            const res = await this.stepOnce();
            this.hasSyncedTip = true;
            if (res.advanced > 0) {
              consecutiveStalls = 0;
              nextDelayMs = this.metrics.tipLagBlocks > 0 ? 50 : this.pollIntervalMs;
            } else if (this.metrics.tipLagBlocks > 0) {
              consecutiveStalls += 1;
              nextDelayMs = Math.min(
                this.pollIntervalMs,
                500 * 2 ** Math.min(4, consecutiveStalls - 1),
              );
            } else {
              consecutiveStalls = 0;
              nextDelayMs = this.pollIntervalMs;
            }
          } catch (err) {
            consecutiveStalls += 1;
            if (consecutiveStalls === 1 || consecutiveStalls % 10 === 0) {
              this.logger.warn('monitor_poll_error', {
                network: this.network,
                consecutive_stalls: consecutiveStalls,
                error: err instanceof Error ? err.message : String(err),
              });
            }
            nextDelayMs = Math.min(
              this.pollIntervalMs,
              500 * 2 ** Math.min(4, consecutiveStalls - 1),
            );
          }
          scheduleNext(nextDelayMs);
        })();
      }, delayMs);
      this.loopTimer.unref();
    };
    scheduleNext(this.metrics.tipLagBlocks > 0 ? 50 : this.pollIntervalMs);
  }

  private isActive(): boolean {
    return !this.stopped && this.haltedReason === null;
  }

  private hasStreamGapOverflow(): boolean {
    return this.streamGapOverflow;
  }

  private consumeStreamGapOverflow(): boolean {
    if (!this.streamGapOverflow) return false;
    this.streamGapOverflow = false;
    return true;
  }

  private async catchUpNearTip(): Promise<void> {
    let consecutiveStalls = 0;
    let totalAdvanced = 0;
    while (this.isActive() && (!this.hasSyncedTip || this.metrics.tipLagBlocks > 4)) {
      try {
        const res = await this.stepOnce();
        this.hasSyncedTip = true;
        if (res.advanced > 0) {
          consecutiveStalls = 0;
          totalAdvanced += res.advanced;
          if (totalAdvanced % 200 < res.advanced && this.metrics.tipLagBlocks > 4) {
            this.logger.info('monitor_catchup_progress', {
              network: this.network,
              tip_lag_blocks: this.metrics.tipLagBlocks,
              blocks_ingested: this.metrics.blocksIngested,
            });
          }
          if (this.metrics.tipLagBlocks > 4) {
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
          }
        } else {
          consecutiveStalls += 1;
          const delayMs = Math.min(
            this.pollIntervalMs,
            500 * 2 ** Math.min(4, consecutiveStalls - 1),
          );
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
        }
      } catch (err) {
        consecutiveStalls += 1;
        if (consecutiveStalls === 1 || consecutiveStalls % 10 === 0) {
          this.logger.warn('monitor_catchup_error', {
            network: this.network,
            consecutive_stalls: consecutiveStalls,
            error: err instanceof Error ? err.message : String(err),
          });
        }
        const delayMs = Math.min(
          this.pollIntervalMs,
          500 * 2 ** Math.min(4, consecutiveStalls - 1),
        );
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delayMs);
        });
      }
    }
  }

  private startLiveStreamLoop(): void {
    if (this.adapter.subscribeCheckpoints === undefined) return;

    const run = async (): Promise<void> => {
      let emptyAttempts = 0;
      while (this.isActive()) {
        await this.catchUpNearTip();
        if (!this.isActive()) break;

        const controller = new AbortController();
        this.streamAbort = controller;
        this.streamGapOverflow = false;
        const beforeFrames = this.metrics.blocksIngested;
        try {
          await this.adapter.subscribeCheckpoints?.(
            controller.signal,
            async (frame: ScannedBlock) => {
              await this.ingestStreamedFrame(frame);
            },
            this.watch,
          );
        } catch (err) {
          if (!this.hasStreamGapOverflow() && this.isActive()) {
            this.logger.warn('monitor_stream_dropped', {
              network: this.network,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
        if (!this.isActive()) break;
        if (this.consumeStreamGapOverflow()) {
          emptyAttempts = 0;
          continue;
        }
        if (this.metrics.blocksIngested > beforeFrames) {
          emptyAttempts = 0;
        } else {
          emptyAttempts += 1;
          if (emptyAttempts >= 3) {
            this.logger.info('monitor_stream_fallback_to_polling', {
              network: this.network,
            });
            this.startPollingLoop();
            return;
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 2_000);
        });
        if (!this.isActive()) break;
        try {
          await this.stepOnce();
        } catch (err) {
          this.logger.warn('monitor_stream_backfill_error', {
            network: this.network,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    };
    void run();
  }

  /**
   * Processes one live-streamed checkpoint/block frame (Sui gRPC `SubscribeCheckpoints` or
   * Solana `blockSubscribe` / Yellowstone gRPC), automatically filling any gap between our cursor
   * and `frame.header.number` first.
   */
  async ingestStreamedFrame(frame: ScannedBlock): Promise<void> {
    if (this.stopped || this.haltedReason !== null) return;
    while (this.stepping) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 25);
      });
    }
    this.stepping = true;
    try {
      const lease = this.lease ?? (await this.renewLease());
      if (lease === null) return;

      const cursor = await this.readCursor(frame.header.number);
      if (frame.header.number <= cursor.height) {
        this.lastStreamFrameMs = Date.now();
        return;
      }

      let expectedHash = cursor.hash;

      const isDirectSparseSuccessor =
        this.adapter.sparseBlockHeights === true &&
        expectedHash !== null &&
        frame.header.parentHash.length > 0 &&
        frame.header.parentHash.toLowerCase() === expectedHash.toLowerCase();

      if (!isDirectSparseSuccessor && frame.header.number > cursor.height + 1n) {
        if (this.adapter.fetchWindow === undefined) return;
        const gapStart = cursor.height + 1n;
        const gapEnd = frame.header.number - 1n;
        const maxStreamGap = BigInt(Math.max(this.windowSize * 8, 128));
        if (gapEnd - gapStart + 1n > maxStreamGap) {
          this.metrics.tipLagBlocks = Number(frame.header.number - cursor.height);
          this.streamGapOverflow = true;
          this.streamAbort?.abort();
          return;
        }
        const chunkSpan = BigInt(this.windowSize);
        for (let c = gapStart; c <= gapEnd; c += chunkSpan) {
          const cEnd = c + chunkSpan - 1n <= gapEnd ? c + chunkSpan - 1n : gapEnd;
          const gapFrames = await this.adapter.fetchWindow(c, cEnd, this.watch);
          for (const gf of gapFrames) {
            if (gf === null) return;
            if (
              expectedHash !== null &&
              gf.header.parentHash.length > 0 &&
              gf.header.parentHash.toLowerCase() !== expectedHash.toLowerCase()
            ) {
              return;
            }
            await this.ingestAndConfirmSingleFrame(lease, gf, frame.header.number);
            expectedHash = gf.header.hash;
          }
        }
      }

      if (
        expectedHash !== null &&
        frame.header.parentHash.length > 0 &&
        frame.header.parentHash.toLowerCase() !== expectedHash.toLowerCase()
      ) {
        return;
      }

      await this.ingestAndConfirmSingleFrame(lease, frame, frame.header.number);
      this.lastStreamFrameMs = Date.now();
    } finally {
      this.stepping = false;
    }
  }

  private async ingestAndConfirmSingleFrame(
    lease: MonitorLease,
    frame: ScannedBlock,
    tipHeight: bigint,
  ): Promise<void> {
    const immediateFinal = this.adapter.streamIsFinalized !== false;
    let confirmTarget = frame.header.number;
    if (!immediateFinal) {
      const finRef = await this.resolveFinalHead({ number: tipHeight, hash: frame.header.hash });
      confirmTarget = finRef.number < frame.header.number ? finRef.number : frame.header.number;
    }

    this.blocksSinceCheckpoint += 1;
    const checkpointNow = this.blocksSinceCheckpoint >= this.checkpointIntervalBlocks;

    const { insertedTransfers, bufferedSweeps } = await ingestCanonicalBlock(this.ds, this.redis, {
      lease,
      header: frame.header,
      candidates: frame.candidates,
      pendingSweepFacts: frame.sweepFacts,
      watch: this.watch,
      registry: this.registry,
      ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
      finalBlockNumber: confirmTarget,
      hasUnconfirmedTransfers: this.hasUnconfirmedTransfers,
      checkpointCursor: checkpointNow,
    });
    if (checkpointNow || insertedTransfers > 0 || bufferedSweeps > 0) {
      this.blocksSinceCheckpoint = 0;
    }
    if (insertedTransfers > 0 || bufferedSweeps > 0) {
      this.hasUnconfirmedTransfers = true;
    }
    this.metrics.blocksIngested += 1;
    this.metrics.transfersDetected += insertedTransfers;

    if (confirmTarget >= 0n && (this.hasUnconfirmedTransfers || checkpointNow)) {
      const { confirmedTransfers, recordedSettlements, remainingUnconfirmed } =
        await confirmUpToFinalHead(this.ds, this.redis, {
          lease,
          finalHeight: confirmTarget,
          tipHeight,
          finalizedSweepFacts: [],
          watch: this.watch,
          cursorTipHeight: frame.header.number,
          cursorTipHash: frame.header.hash,
          writeFinalCursor: checkpointNow,
        });
      this.hasUnconfirmedTransfers = remainingUnconfirmed > 0;
      this.metrics.transfersConfirmed += confirmedTransfers;
      this.metrics.settlementsRecorded += recordedSettlements;
    }
    this.metrics.tipLagBlocks = 0;
    this.metrics.finalLagBlocks = Number(
      tipHeight > confirmTarget ? tipHeight - confirmTarget : 0n,
    );
  }

  private async renewLease(): Promise<MonitorLease | null> {
    if (this.stopped) return null;
    this.lease = await acquireOrRenewMonitorLease(this.redis, this.network, this.holderId);
    return this.lease;
  }

  private async readCursor(
    tipNumber: bigint,
  ): Promise<{ height: bigint; hash: string | null; finalHeight: bigint; existed: boolean }> {
    const cached = await getMonitorCursorCache(this.redis, this.network);
    if (cached !== null) {
      return {
        height: BigInt(cached.tipBlock),
        hash: cached.tipHash.length > 0 ? cached.tipHash : null,
        finalHeight: BigInt(cached.finalBlock),
        existed: true,
      };
    }

    const cursorRows: Array<{
      tip_block: string;
      tip_hash: string;
      final_block: string;
    }> = await this.ds.query(
      `SELECT tip_block::text, tip_hash, final_block::text FROM monitor_cursors WHERE network = $1`,
      [this.network],
    );

    if (cursorRows[0] === undefined) {
      const initHeight =
        this.startBlockNumber !== undefined
          ? this.startBlockNumber - 1n
          : tipNumber > 0n
            ? tipNumber - 1n
            : -1n;
      return {
        height: initHeight,
        hash: null,
        finalHeight: initHeight >= 0n ? initHeight : 0n,
        existed: false,
      };
    }

    return {
      height: BigInt(cursorRows[0].tip_block),
      hash: cursorRows[0].tip_hash.length > 0 ? cursorRows[0].tip_hash : null,
      finalHeight: BigInt(cursorRows[0].final_block),
      existed: true,
    };
  }

  private async resolveFinalHead(tipRef: BlockRef): Promise<BlockRef> {
    const regNet = this.registry.getNetwork(this.network);
    const kind = regNet?.finality.kind;
    const now = Date.now();
    const shouldThrottle = kind === 'tag' || this.adapter.streamIsFinalized === false;

    if (
      shouldThrottle &&
      this.finalHeadPollIntervalMs > 0 &&
      this.lastFinalRef !== null &&
      now - this.lastFinalReadMs < this.finalHeadPollIntervalMs
    ) {
      return this.lastFinalRef;
    }

    const ref = await this.adapter.finalHead(tipRef);
    this.lastFinalRef = ref;
    this.lastFinalReadMs = now;
    return ref;
  }

  private async handleBlockFailure(
    lease: MonitorLease,
    blockNumber: bigint,
    reason: string,
    tipHeight: bigint,
    prevFinalHeight: bigint,
  ): Promise<'retry' | 'skipped'> {
    this.metrics.nullBlockRetries += 1;
    const prev = this.failedBlockAttempts.get(blockNumber);
    const count = (prev?.count ?? 0) + 1;
    this.failedBlockAttempts.set(blockNumber, { count, lastError: reason });

    if (count < this.maxBlockRetries || blockNumber >= tipHeight) {
      return 'retry';
    }

    let nextBlockReadable: boolean;
    try {
      const probe = await this.adapter.block(blockNumber + 1n);
      nextBlockReadable = probe !== null;
    } catch {
      nextBlockReadable = false;
    }

    if (!nextBlockReadable) {
      return 'retry';
    }

    await recordFailedBlock(this.ds, this.redis, {
      lease,
      blockNumber,
      errorMessage: reason,
      finalBlockNumber: prevFinalHeight,
    });
    this.failedBlockAttempts.delete(blockNumber);
    this.blocksSinceCheckpoint = 0;
    this.metrics.blocksFailed += 1;
    return 'skipped';
  }

  private async fetchSingleFallback(height: bigint): Promise<ScannedBlock | null> {
    if (this.adapter.fetchWindow !== undefined) {
      const [frame] = await this.adapter.fetchWindow(height, height, this.watch);
      return frame ?? null;
    }
    const header = await this.adapter.block(height);
    if (header === null) return null;
    const candidates =
      this.adapter.scan !== undefined ? await this.adapter.scan(header, this.watch) : [];
    const sweepFacts =
      this.adapter.sweepFacts !== undefined ? await this.adapter.sweepFacts(header, this.watch) : [];
    return { header, candidates, sweepFacts };
  }

  /**
   * Executes one deterministic sync pass (acquires Redis lease, ingests available blocks in batched
   * windows up to tip, handles reorgs via Redis 64-block ring & poison-pill blocks, and promotes
   * canonical incoming + sweep transfers at finality with ZERO extra RPC calls).
   */
  async stepOnce(maxBlocksPerStep = 50): Promise<{ readonly advanced: number }> {
    if (this.stopped || this.haltedReason !== null || this.stepping) {
      return { advanced: 0 };
    }
    this.stepping = true;
    try {
      const lease = await this.renewLease();
      if (lease === null) {
        return { advanced: 0 };
      }

      const tipRef = await this.adapter.tip();
      const finalRef = await this.resolveFinalHead(tipRef);
      const cursor = await this.readCursor(tipRef.number);

      let cursorHeight = cursor.height;
      let cursorHash = cursor.hash;
      const prevFinalHeight = cursor.finalHeight;
      let advanced = 0;

      while (cursorHeight < tipRef.number && advanced < maxBlocksPerStep && this.haltedReason === null) {
        const remainingBudget = BigInt(maxBlocksPerStep - advanced);
        const maxWindow = BigInt(this.windowSize);
        const span =
          tipRef.number - cursorHeight < maxWindow ? tipRef.number - cursorHeight : maxWindow;
        const cappedSpan = span < remainingBudget ? span : remainingBudget;
        const windowStart = cursorHeight + 1n;
        const windowEnd = cursorHeight + cappedSpan;

        let frames: readonly (ScannedBlock | null)[];
        if (this.adapter.fetchWindow !== undefined) {
          try {
            frames = await this.adapter.fetchWindow(windowStart, windowEnd, this.watch);
          } catch (batchErr) {
            try {
              frames = [await this.fetchSingleFallback(windowStart)];
            } catch (singleErr) {
              const errMsg =
                singleErr instanceof Error
                  ? singleErr.message
                  : batchErr instanceof Error
                    ? batchErr.message
                    : String(batchErr);
              const outcome = await this.handleBlockFailure(
                lease,
                windowStart,
                errMsg,
                tipRef.number,
                prevFinalHeight,
              );
              if (outcome === 'skipped') {
                cursorHeight = windowStart;
                cursorHash = null;
                advanced += 1;
                continue;
              }
              break;
            }
          }
        } else {
          try {
            frames = [await this.fetchSingleFallback(windowStart)];
          } catch (singleErr) {
            const errMsg = singleErr instanceof Error ? singleErr.message : String(singleErr);
            const outcome = await this.handleBlockFailure(
              lease,
              windowStart,
              errMsg,
              tipRef.number,
              prevFinalHeight,
            );
            if (outcome === 'skipped') {
              cursorHeight = windowStart;
              cursorHash = null;
              advanced += 1;
              continue;
            }
            break;
          }
        }

        let stopOuterLoop = false;
        let windowInterrupted = false;
        for (let i = 0; i < frames.length; i += 1) {
          const frame = frames[i] ?? null;
          const nextHeight = frame !== null ? frame.header.number : cursorHeight + 1n;

          if (frame === null) {
            const outcome = await this.handleBlockFailure(
              lease,
              nextHeight,
              'null_block_response',
              tipRef.number,
              prevFinalHeight,
            );
            if (outcome === 'skipped') {
              cursorHeight = nextHeight;
              cursorHash = null;
              advanced += 1;
              windowInterrupted = true;
              break;
            }
            windowInterrupted = true;
            stopOuterLoop = true;
            break;
          }

          if (
            cursorHash !== null &&
            frame.header.parentHash.length > 0 &&
            frame.header.parentHash.toLowerCase() !== cursorHash.toLowerCase()
          ) {
            const rewound = await this.handleReorg(
              lease,
              cursorHeight,
              prevFinalHeight,
              frame.header,
            );
            if (!rewound.ok) {
              this.haltedReason = rewound.reason;
              this.metrics.reorgTooDeep = true;
              windowInterrupted = true;
              stopOuterLoop = true;
              break;
            }
            if (rewound.ancestorHeight >= cursorHeight) {
              // RPC returned an inconsistent parentHash for N+1 while block N still matches;
              // stop this tick cleanly instead of spinning in a tight loop.
              windowInterrupted = true;
              stopOuterLoop = true;
              break;
            }
            cursorHeight = rewound.ancestorHeight;
            cursorHash = rewound.ancestorHash;
            this.blocksSinceCheckpoint = 0;
            this.metrics.reorgCount += 1;
            windowInterrupted = true;
            break;
          }

          this.blocksSinceCheckpoint += 1;
          const checkpointNow = this.blocksSinceCheckpoint >= this.checkpointIntervalBlocks;

          const { insertedTransfers, bufferedSweeps } = await ingestCanonicalBlock(
            this.ds,
            this.redis,
            {
              lease,
              header: frame.header,
              candidates: frame.candidates,
              pendingSweepFacts: frame.sweepFacts,
              watch: this.watch,
              registry: this.registry,
              ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
              finalBlockNumber: prevFinalHeight,
              hasUnconfirmedTransfers: this.hasUnconfirmedTransfers,
              checkpointCursor: checkpointNow,
            },
          );
          if (checkpointNow || insertedTransfers > 0 || bufferedSweeps > 0) {
            this.blocksSinceCheckpoint = 0;
          }
          if (insertedTransfers > 0 || bufferedSweeps > 0) {
            this.hasUnconfirmedTransfers = true;
          }

          this.failedBlockAttempts.delete(nextHeight);
          this.metrics.blocksIngested += 1;
          this.metrics.transfersDetected += insertedTransfers;
          cursorHeight = frame.header.number;
          cursorHash = frame.header.hash;
          advanced += 1;
        }

        if (this.adapter.sparseBlockHeights === true && !windowInterrupted && cursorHeight < windowEnd) {
          cursorHeight = windowEnd;
          if (frames.length === 0) {
            advanced += 1;
          }
        }

        if (stopOuterLoop) break;
      }

      // Confirmation pass + canonical sweep promotion (`SWP-05`, ZERO extra RPC calls!)
      const effectiveFinal = finalRef.number < cursorHeight ? finalRef.number : cursorHeight;
      if (
        effectiveFinal >= 0n &&
        this.haltedReason === null &&
        (this.hasUnconfirmedTransfers || effectiveFinal > prevFinalHeight)
      ) {
        const { confirmedTransfers, recordedSettlements, remainingUnconfirmed } =
          await confirmUpToFinalHead(this.ds, this.redis, {
            lease,
            finalHeight: effectiveFinal,
            tipHeight: tipRef.number,
            finalizedSweepFacts: [],
            watch: this.watch,
            cursorTipHeight: cursorHeight >= 0n ? cursorHeight : 0n,
            cursorTipHash: cursorHash ?? '',
            writeFinalCursor: this.blocksSinceCheckpoint === 0 || effectiveFinal > prevFinalHeight,
          });
        this.hasUnconfirmedTransfers = remainingUnconfirmed > 0;
        this.metrics.transfersConfirmed += confirmedTransfers;
        this.metrics.settlementsRecorded += recordedSettlements;
      }

      this.metrics.tipLagBlocks = Number(
        tipRef.number > cursorHeight ? tipRef.number - cursorHeight : 0n,
      );
      this.metrics.finalLagBlocks = Number(
        finalRef.number > effectiveFinal ? finalRef.number - effectiveFinal : 0n,
      );

      return { advanced };
    } finally {
      this.stepping = false;
    }
  }

  private async handleReorg(
    lease: MonitorLease,
    cursorHeight: bigint,
    finalHeight: bigint,
    divergingHeader: BlockHeader,
  ): Promise<
    | { readonly ok: true; readonly ancestorHeight: bigint; readonly ancestorHash: string }
    | { readonly ok: false; readonly reason: string }
  > {
    let checkHeight = cursorHeight;
    let steps = 0;

    while (steps <= this.reorgWindow && checkHeight >= 0n) {
      if (checkHeight < finalHeight) {
        return {
          ok: false,
          reason: `Reorg crossed final_block_number (${finalHeight.toString(10)}) on ${this.network}`,
        };
      }

      const chainHeader =
        checkHeight === divergingHeader.number
          ? divergingHeader
          : await this.adapter.block(checkHeight);
      if (chainHeader === null) {
        return {
          ok: false,
          reason: `Null block while walking back reorg at height ${checkHeight.toString(10)}`,
        };
      }

      const stored = await getMonitorRingBlock(this.redis, this.network, checkHeight);
      if (
        stored !== null &&
        stored.status === 'ingested' &&
        stored.hash.toLowerCase() === chainHeader.hash.toLowerCase()
      ) {
        await rewindReorgToAncestor(this.ds, this.redis, {
          lease,
          ancestorHeight: checkHeight,
          ancestorHash: stored.hash,
          finalHeight,
        });
        return { ok: true, ancestorHeight: checkHeight, ancestorHash: stored.hash };
      }

      if (checkHeight === 0n) break;
      checkHeight -= 1n;
      steps += 1;
    }

    return {
      ok: false,
      reason: `Reorg exceeded reorgWindow (${String(this.reorgWindow)}) on ${this.network}`,
    };
  }

  /** Audit-logged operator rescan (`MON-01`): rescans `[from, to]` idempotently in batched windows. */
  async rescanRange(from: bigint, to: bigint): Promise<{ readonly scannedBlocks: number }> {
    let scanned = 0;
    const lease = await this.renewLease();
    if (lease === null) {
      throw new Error(`Unable to acquire monitor lease for rescan on ${this.network}`);
    }
    const finalRef = await this.adapter.finalHead();
    const span = BigInt(this.windowSize);

    for (let cursor = from; cursor <= to; cursor += span) {
      const end = cursor + span - 1n <= to ? cursor + span - 1n : to;
      const frames =
        this.adapter.fetchWindow !== undefined
          ? await this.adapter.fetchWindow(cursor, end, this.watch)
          : await Promise.all(
              Array.from({ length: Number(end - cursor + 1n) }, (_, idx) =>
                this.fetchSingleFallback(cursor + BigInt(idx)),
              ),
            );

      for (const frame of frames) {
        if (frame === null) continue;
        const isFinal = frame.header.number <= finalRef.number;
        await assertLeaseFence(this.redis, lease);
        await this.ds.transaction(async (mgr) => {
          for (const c of frame.candidates) {
            const res = await upsertCandidateTransfer(mgr, {
              candidate: c,
              watch: this.watch,
              registry: this.registry,
              ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
              initialStatus: isFinal ? 'confirmed' : 'detected',
            });
            if (res.changed && res.digest !== null) {
              await applyTransition(mgr, res.digest, {
                kind: 'transfer',
                network: c.network,
                txHash: c.txHash,
                source: c.source,
              });
            }
          }
          if (isFinal && frame.sweepFacts.length > 0) {
            await applyFinalizedSweepFacts(mgr, frame.sweepFacts, this.watch);
          }
        });
        scanned += 1;
      }
    }

    return { scannedBlocks: scanned };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.streamAbort !== undefined) {
      this.streamAbort.abort();
      this.streamAbort = undefined;
    }
    if (this.loopTimer !== undefined) {
      clearTimeout(this.loopTimer);
      this.loopTimer = undefined;
    }
    if (this.leaseTimer !== undefined) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = undefined;
    }
    if (this.lease !== null) {
      await releaseMonitorLease(this.redis, this.lease);
      this.lease = null;
    }
    await this.adapter.close?.();
  }
}
