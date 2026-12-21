import { applyTransition } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import type {
  BlockHeader,
  BlockRef,
  FamilyAdapter,
  ScannedBlock,
  WatchSet,
} from './families/adapter.js';
import {
  WatchSetManager,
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
  readonly watch: WatchSet;
  readonly registry: RegistryClient;
  readonly holderId: string;
  readonly reorgWindow?: number;
  readonly pollIntervalMs?: number;
  /**
   * Minimum interval between `tag`-based `finalHead()` RPC calls (ms).
   * `depth` and `checkpoint` chains compute finality locally with 0 RPC calls regardless.
   * Defaults to `0` (always fresh in tests; `startMonitorProcess` sets `15_000` in production).
   */
  readonly finalHeadPollIntervalMs?: number;
  /** Blocks requested per `adapter.fetchWindow()` batch (default `8`). */
  readonly windowSize?: number;
  /**
   * Bounded retries for a single failing block before probing `N+1` to distinguish a poison-pill
   * block from a provider outage (default `5`). Set to `Infinity` to never skip poison blocks.
   */
  readonly maxBlockRetries?: number;
  readonly startBlockNumber?: bigint;
  readonly prefundSenders?: ReadonlySet<string>;
  /** Enables live gRPC/push checkpoint streaming when `adapter.subscribeCheckpoints` exists. */
  readonly useLiveStream?: boolean;
}

/**
 * Industry-scale single-writer fenced block follower (`MON-01`, `MON-02`, `SWP-05`):
 * - Acquires & renews `monitor_leases` (30s expiry, renewed every 10s).
 * - Ingests batched windows (`adapter.fetchWindow`) with 0 redundant finality-pass RPC calls
 *   (buffers tip-ingested sweep facts in `monitor_pending_sweep_facts` and promotes them atomically
 *   at canonical finality).
 * - Walks gaplessly `cursor + 1`, handles reorg unwinds within `reorgWindow`, halts on reorgs
 *   deeper than `reorgWindow` or below finality.
 * - Poison-pill block protection: retries a failing block up to `maxBlockRetries` times across all
 *   providers; if `N+1` is readable (proving the chain/providers are healthy, not an outage),
 *   records block `N` as `'failed'` in `monitor_blocks`, advances the cursor, and keeps moving
 *   without stalling or accumulating an unbounded retry queue.
 * - Supports native live streaming (Sui gRPC `SubscribeCheckpoints`) with automatic gap backfill.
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
  private readonly watch: WatchSet;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly reorgWindow: number;
  private readonly pollIntervalMs: number;
  private readonly finalHeadPollIntervalMs: number;
  private readonly windowSize: number;
  private readonly maxBlockRetries: number;
  private readonly startBlockNumber: bigint | undefined;
  private readonly prefundSenders: ReadonlySet<string> | undefined;
  private readonly useLiveStream: boolean;

  private lease: MonitorLease | null = null;
  private stopped = false;
  private haltedReason: string | null = null;
  private loopTimer: ReturnType<typeof setTimeout> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private streamAbort: AbortController | undefined;
  private stepping = false;

  private lastFinalRef: BlockRef | null = null;
  private lastFinalReadMs = 0;
  private lastStreamFrameMs = 0;
  private readonly failedBlockAttempts = new Map<bigint, { count: number; lastError: string }>();

  constructor(options: BlockFollowerWorkerOptions) {
    this.adapter = options.adapter;
    this.network = options.adapter.network;
    this.ds = options.dataSource;
    this.watch = options.watch;
    this.registry = options.registry;
    this.holderId = options.holderId;
    const regNet = options.registry.getNetwork(this.network);
    this.reorgWindow = options.reorgWindow ?? regNet?.finality.reorgWindow ?? 64;
    this.pollIntervalMs = options.pollIntervalMs ?? 4_000;
    this.finalHeadPollIntervalMs = options.finalHeadPollIntervalMs ?? 0;
    this.windowSize = Math.max(1, options.windowSize ?? 20);
    this.maxBlockRetries = Math.max(1, options.maxBlockRetries ?? 5);
    this.startBlockNumber = options.startBlockNumber;
    this.prefundSenders = options.prefundSenders;
    this.useLiveStream = options.useLiveStream ?? true;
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
      void this.renewLease();
    }, 10_000);
    this.leaseTimer.unref();

    // Run initial catch-up sync before opening live streams so streams start near tip (0 giant gap!)
    await this.stepOnce();
    if (this.useLiveStream && this.adapter.subscribeCheckpoints !== undefined) {
      for (let pass = 0; pass < 5 && this.metrics.tipLagBlocks > 4 && this.isActive(); pass += 1) {
        const res = await this.stepOnce();
        if (res.advanced === 0) break;
      }
      this.startLiveStreamLoop();
      // Low-frequency safety poll only fires when the live stream has been silent for >15s
      const scheduleSafety = (): void => {
        if (!this.isActive()) return;
        this.loopTimer = setTimeout(() => {
          void (async () => {
            if (Date.now() - this.lastStreamFrameMs > 15_000) {
              try {
                await this.stepOnce();
              } catch {
                // Retry on next safety tick
              }
            }
            scheduleSafety();
          })();
        }, Math.max(this.pollIntervalMs, 30_000));
        this.loopTimer.unref();
      };
      scheduleSafety();
    } else {
      this.startPollingLoop();
    }
  }

  private startPollingLoop(): void {
    // Self-scheduling catch-up loop:
    // - When genuinely advancing behind tip, yields briefly (50ms) while RpcProviderPool's GCRA
    //   pacer spaces batch cadence smoothly (essential for 200ms Base / 250ms Arbitrum!).
    // - When caught up, sleeps `pollIntervalMs` so the next tick batches multiple new blocks cleanly.
    // - When a step errors or stalls (`advanced === 0`), backs off exponentially up to
    //   `pollIntervalMs` instead of hammering a rate-limited or degraded RPC every 50ms.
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
          } catch {
            consecutiveStalls += 1;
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

  private startLiveStreamLoop(): void {
    if (this.adapter.subscribeCheckpoints === undefined) return;

    const run = async (): Promise<void> => {
      let emptyAttempts = 0;
      while (this.isActive()) {
        const controller = new AbortController();
        this.streamAbort = controller;
        const beforeFrames = this.metrics.blocksIngested;
        try {
          await this.adapter.subscribeCheckpoints?.(
            controller.signal,
            async (frame: ScannedBlock) => {
              await this.ingestStreamedFrame(frame);
            },
            this.watch,
          );
        } catch {
          // Stream dropped (e.g. server max connection age or unsupported WS method) -> backfill gap
        }
        if (!this.isActive()) break;
        if (this.metrics.blocksIngested > beforeFrames) {
          emptyAttempts = 0;
        } else {
          emptyAttempts += 1;
          if (emptyAttempts >= 3) {
            // Configured providers do not support live streaming -> seamlessly hand over to HTTP polling loop
            this.startPollingLoop();
            return;
          }
        }
        await new Promise<void>((resolve) => {
          setTimeout(resolve, 2_000);
        });
        await this.stepOnce();
      }
    };
    void run();
  }

  /**
   * Processes one live-streamed checkpoint/block frame (Sui gRPC `SubscribeCheckpoints` or
   * Solana `blockSubscribe` / Yellowstone gRPC), automatically filling any gap between our durable
   * Postgres cursor and `frame.header.number` first.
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
        return; // Already ingested
      }

      let expectedHash = cursor.hash;

      // Cryptographic skipped-slot fast path for sparse chains (Solana): if `frame.parentHash`
      // directly equals our last ingested blockhash, zero non-skipped blocks exist in between!
      const isDirectSparseSuccessor =
        this.adapter.sparseBlockHeights === true &&
        expectedHash !== null &&
        frame.header.parentHash.length > 0 &&
        frame.header.parentHash.toLowerCase() === expectedHash.toLowerCase();

      // Fill any missed gap between durable cursor and the newly streamed frame in bounded
      // `windowSize` chunks so progress is persisted incrementally; NEVER skip over a null gap!
      if (!isDirectSparseSuccessor && frame.header.number > cursor.height + 1n) {
        if (this.adapter.fetchWindow === undefined) return;
        const gapStart = cursor.height + 1n;
        const gapEnd = frame.header.number - 1n;
        const maxStreamGap = BigInt(Math.max(this.windowSize * 8, 128));
        if (gapEnd - gapStart + 1n > maxStreamGap) {
          // Huge outage gap -> let safety poll / stepOnce catch up cleanly without holding live frames
          return;
        }
        const chunkSpan = BigInt(this.windowSize);
        for (let c = gapStart; c <= gapEnd; c += chunkSpan) {
          const cEnd = c + chunkSpan - 1n <= gapEnd ? c + chunkSpan - 1n : gapEnd;
          const gapFrames = await this.adapter.fetchWindow(c, cEnd, this.watch);
          for (const gf of gapFrames) {
            if (gf === null) {
              // Abort advancing to future `frame` so safety poll retries the missing gap height
              return;
            }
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

    const { insertedTransfers } = await ingestCanonicalBlock(this.ds, {
      lease,
      header: frame.header,
      candidates: frame.candidates,
      pendingSweepFacts: frame.sweepFacts,
      watch: this.watch,
      registry: this.registry,
      ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
      finalBlockNumber: confirmTarget,
    });
    this.metrics.blocksIngested += 1;
    this.metrics.transfersDetected += insertedTransfers;

    if (confirmTarget >= 0n) {
      const { confirmedTransfers, recordedSettlements } = await confirmUpToFinalHead(this.ds, {
        lease,
        finalHeight: confirmTarget,
        tipHeight,
        finalizedSweepFacts: [],
        watch: this.watch,
      });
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
    this.lease = await acquireOrRenewMonitorLease(this.ds, this.network, this.holderId);
    return this.lease;
  }

  private async readCursor(
    tipNumber: bigint,
  ): Promise<{ height: bigint; hash: string | null; finalHeight: bigint; existed: boolean }> {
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

  /**
   * Handles a failed/null block at `blockNumber`:
   * - Retries up to `maxBlockRetries` times (protecting against transient RPC lag).
   * - On reaching `maxBlockRetries`, probes `blockNumber + 1` (if `<= tipHeight`):
   *   - If `blockNumber + 1` ALSO fails -> provider outage! Wait and retry; NEVER skip blocks.
   *   - If `blockNumber + 1` SUCCEEDS -> single poison-pill block! Record `status='failed'` in
   *     `monitor_blocks`, advance cursor past `blockNumber`, and continue cleanly.
   */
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

    // Outage guard: probe N + 1 before concluding block N is a poison pill
    let nextBlockReadable: boolean;
    try {
      const probe = await this.adapter.block(blockNumber + 1n);
      nextBlockReadable = probe !== null;
    } catch {
      nextBlockReadable = false;
    }

    if (!nextBlockReadable) {
      // Provider/network outage — do NOT advance cursor or skip blocks!
      return 'retry';
    }

    await recordFailedBlock(this.ds, {
      lease,
      blockNumber,
      errorMessage: reason,
      finalBlockNumber: prevFinalHeight,
    });
    this.failedBlockAttempts.delete(blockNumber);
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
   * Executes one deterministic sync pass (acquires lease if needed, ingests available blocks
   * in batched windows up to tip, handles reorgs & poison-pill blocks, and promotes canonical
   * transfers + buffered sweep facts at finality with ZERO extra RPC calls).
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
            // Batch failed -> isolate the single next block to distinguish poison pill vs outage
            try {
              frames = [await this.fetchSingleFallback(windowStart)];
            } catch (singleErr) {
              const errMsg =
                singleErr instanceof Error
                  ? singleErr.message
                  : batchErr instanceof Error
                    ? batchErr.message
                    : String(singleErr);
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
              break; // Break inner window loop so next iteration fetches cleanly from nextHeight + 1
            }
            windowInterrupted = true;
            stopOuterLoop = true;
            break;
          }

          // Parent-hash continuity check -> reorg rewind if mismatched (skipped right after a failed block)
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
            cursorHeight = rewound.ancestorHeight;
            cursorHash = rewound.ancestorHash;
            this.metrics.reorgCount += 1;
            windowInterrupted = true;
            break; // Re-fetch from rewound ancestor on the new canonical branch
          }

          const { insertedTransfers } = await ingestCanonicalBlock(this.ds, {
            lease,
            header: frame.header,
            candidates: frame.candidates,
            pendingSweepFacts: frame.sweepFacts,
            watch: this.watch,
            registry: this.registry,
            ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
            finalBlockNumber: prevFinalHeight,
          });

          this.failedBlockAttempts.delete(nextHeight);
          this.metrics.blocksIngested += 1;
          this.metrics.transfersDetected += insertedTransfers;
          cursorHeight = frame.header.number;
          cursorHash = frame.header.hash;
          advanced += 1;
        }

        // On sparse-height chains (Solana skipped slots), advance past any trailing skipped slots in this window
        if (this.adapter.sparseBlockHeights === true && !windowInterrupted && cursorHeight < windowEnd) {
          cursorHeight = windowEnd;
          if (frames.length === 0) {
            advanced += 1;
          }
        }

        if (stopOuterLoop) break;
      }

      // Confirmation pass + canonical buffered SweepFact promotion (`SWP-05`, ZERO extra RPC calls!)
      const effectiveFinal = finalRef.number < cursorHeight ? finalRef.number : cursorHeight;
      if (effectiveFinal >= 0n && this.haltedReason === null) {
        const { confirmedTransfers, recordedSettlements } = await confirmUpToFinalHead(this.ds, {
          lease,
          finalHeight: effectiveFinal,
          tipHeight: tipRef.number,
          finalizedSweepFacts: [],
          watch: this.watch,
        });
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

      const stored: Array<{ block_hash: string }> = await this.ds.query(
        `SELECT block_hash FROM monitor_blocks WHERE network = $1 AND block_number = $2::numeric AND status = 'ingested'`,
        [this.network, checkHeight.toString(10)],
      );
      const match = stored.find(
        (s) => s.block_hash.toLowerCase() === chainHeader.hash.toLowerCase(),
      );
      if (match !== undefined) {
        await rewindReorgToAncestor(this.ds, {
          lease,
          ancestorHeight: checkHeight,
          ancestorHash: match.block_hash,
        });
        return { ok: true, ancestorHeight: checkHeight, ancestorHash: match.block_hash };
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
        await this.ds.transaction(async (mgr) => {
          await assertLeaseFence(mgr, lease);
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
      await releaseMonitorLease(this.ds, this.lease);
      this.lease = null;
    }
    await this.adapter.close?.();
  }
}

export interface AddressPollerWorkerOptions {
  readonly adapter: FamilyAdapter;
  readonly dataSource: DataSource;
  readonly watch: WatchSet;
  readonly registry: RegistryClient;
  readonly holderId: string;
  readonly pollIntervalMs?: number;
  readonly warmPollIntervalMs?: number;
  readonly coldPollIntervalMs?: number;
  readonly tierBatchLimit?: number;
  /** Max changed warm/cold addresses signature-polled per tick so warm sweeps never starve hot checkouts (default `5`). */
  readonly maxWarmChangesPerTick?: number;
  readonly prefundSenders?: ReadonlySet<string>;
}

/**
 * Industry-scale tiered address-poller worker (Solana `MON-01`, `MON-07`):
 * - Runs `pollProgramSweeps()` (1 RPC call per tick for ALL deposits) to capture every finalized
 *   sweep, deferred outcome, and pay-and-sweep-in-one-tx.
 * - Polls `hot` addresses at `pollIntervalMs` (default 5s) with confirmed-gated finality reads.
 * - Checks `warm` (default 5 min) and `cold` (default 6 h) addresses in 100-account
 *   `getMultipleAccounts` batches, invoking `getSignaturesForAddress` ONLY on balance changes.
 */
export class AddressPollerWorker {
  readonly network: string;
  private readonly adapter: FamilyAdapter;
  private readonly ds: DataSource;
  private readonly watch: WatchSet;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly pollIntervalMs: number;
  private readonly warmPollIntervalMs: number;
  private readonly coldPollIntervalMs: number;
  private readonly tierBatchLimit: number;
  private readonly maxWarmChangesPerTick: number;
  private readonly prefundSenders: ReadonlySet<string> | undefined;
  private lease: MonitorLease | null = null;
  private stopped = false;
  private polling = false;
  private loopTimer: ReturnType<typeof setTimeout> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: AddressPollerWorkerOptions) {
    this.adapter = options.adapter;
    this.network = options.adapter.network;
    this.ds = options.dataSource;
    this.watch = options.watch;
    this.registry = options.registry;
    this.holderId = options.holderId;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
    this.warmPollIntervalMs = options.warmPollIntervalMs ?? 5 * 60_000;
    this.coldPollIntervalMs = options.coldPollIntervalMs ?? 6 * 60 * 60_000;
    this.tierBatchLimit = options.tierBatchLimit ?? 200;
    this.maxWarmChangesPerTick = Math.max(1, options.maxWarmChangesPerTick ?? 5);
    this.prefundSenders = options.prefundSenders;
  }

  async start(): Promise<void> {
    this.stopped = false;
    this.leaseTimer = setInterval(() => {
      void acquireOrRenewMonitorLease(this.ds, this.network, this.holderId).then((l) => {
        this.lease = l;
      });
    }, 10_000);
    this.leaseTimer.unref();

    // Acquire lease immediately and schedule self-paced polling loop (never blocks boot on large warm sweeps)
    await acquireOrRenewMonitorLease(this.ds, this.network, this.holderId).then((l) => {
      this.lease = l;
    });

    const scheduleNext = (delayMs: number): void => {
      if (this.stopped) return;
      this.loopTimer = setTimeout(() => {
        void (async () => {
          try {
            await this.pollOnce();
          } catch {
            // Retry on next poll tick
          }
          scheduleNext(this.pollIntervalMs);
        })();
      }, delayMs);
      this.loopTimer.unref();
    };
    scheduleNext(0);
  }

  private async persistPolledAddress(
    lease: MonitorLease,
    addr: string,
    sinceSig: string | undefined,
    observedBalance?: bigint,
  ): Promise<void> {
    if (this.adapter.poll === undefined) return;
    const pendingRows: Array<{ cnt: string }> = await this.ds.query(
      `
      SELECT count(*)::text AS cnt
      FROM transfers t
      INNER JOIN watched_deposits wd ON wd.digest = t.digest
      WHERE t.network = $1 AND wd.address = $2 AND t.status IN ('detected', 'confirming')
      `,
      [this.network, addr],
    );
    const hasPendingUnfinalized = Number(pendingRows[0]?.cnt ?? '0') > 0;
    const batch = await this.adapter.poll(addr, sinceSig, this.watch, { hasPendingUnfinalized });

    await this.ds.transaction(async (mgr) => {
      await assertLeaseFence(mgr, lease);
      for (const t of batch.transfers) {
        const res = await upsertCandidateTransfer(mgr, {
          candidate: t,
          watch: this.watch,
          registry: this.registry,
          ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
          initialStatus: 'detected',
        });
        if (res.changed && res.digest !== null) {
          await applyTransition(mgr, res.digest, {
            kind: 'transfer',
            network: t.network,
            txHash: t.txHash,
            source: t.source,
          });
        }
      }
      for (const t of batch.finalizedTransfers) {
        const res = await upsertCandidateTransfer(mgr, {
          candidate: t,
          watch: this.watch,
          registry: this.registry,
          ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
          initialStatus: 'confirmed',
        });
        if (res.changed && res.digest !== null) {
          await applyTransition(mgr, res.digest, {
            kind: 'transfer',
            network: t.network,
            txHash: t.txHash,
            source: t.source,
          });
        }
      }
      if (batch.finalizedSweepFacts.length > 0) {
        await applyFinalizedSweepFacts(mgr, batch.finalizedSweepFacts, this.watch);
      }
      await mgr.query(
        `
        INSERT INTO monitor_address_cursors (network, address, last_signature, last_balance, last_polled_at, updated_at)
        VALUES ($1, $2, $3, $4, now(), now())
        ON CONFLICT (network, address) DO UPDATE
        SET last_signature = COALESCE(EXCLUDED.last_signature, monitor_address_cursors.last_signature),
            last_balance = COALESCE(EXCLUDED.last_balance, monitor_address_cursors.last_balance),
            last_polled_at = now(),
            updated_at = now()
        `,
        [
          this.network,
          addr,
          batch.newestFinalizedSignature ?? sinceSig ?? null,
          observedBalance !== undefined ? observedBalance.toString(10) : null,
        ],
      );
    });
  }

  private async pollBalanceCheckedTier(
    lease: MonitorLease,
    tier: 'warm' | 'cold',
    minAgeMs: number,
  ): Promise<number> {
    if (!(this.watch instanceof WatchSetManager) || this.adapter.checkAccountBalances === undefined) {
      return 0;
    }
    const due = await this.watch.queryDueTierAddresses({
      network: this.network,
      tier,
      minAgeMs,
      limit: this.tierBatchLimit,
    });
    if (due.length === 0) return 0;

    const balances = await this.adapter.checkAccountBalances(due.map((d) => d.address));
    let polled = 0;

    for (const entry of due) {
      const currentBal = balances.get(entry.address) ?? 0n;
      const changed =
        entry.lastBalance === null ? currentBal > 0n : currentBal !== entry.lastBalance;

      if (changed && polled < this.maxWarmChangesPerTick) {
        await this.persistPolledAddress(
          lease,
          entry.address,
          entry.lastSignature ?? undefined,
          currentBal,
        );
        polled += 1;
      } else if (!changed) {
        await this.ds.query(
          `
          INSERT INTO monitor_address_cursors (network, address, last_signature, last_balance, last_polled_at, updated_at)
          VALUES ($1, $2, $3, $4, now(), now())
          ON CONFLICT (network, address) DO UPDATE
          SET last_balance = EXCLUDED.last_balance,
              last_polled_at = now(),
              updated_at = now()
          `,
          [this.network, entry.address, entry.lastSignature, currentBal.toString(10)],
        );
      }
    }

    return polled;
  }

  async pollOnce(): Promise<{ readonly addressesPolled: number; readonly programSweepsPolled: boolean }> {
    if (this.stopped || this.polling || this.adapter.poll === undefined) {
      return { addressesPolled: 0, programSweepsPolled: false };
    }
    this.polling = true;
    try {
      const lease = await acquireOrRenewMonitorLease(this.ds, this.network, this.holderId);
      this.lease = lease;
      if (lease === null) return { addressesPolled: 0, programSweepsPolled: false };

      let programSweepsPolled = false;

      // 1. O(1) program-level sweep & pay-and-sweep watcher (1 call covers ALL 10M+ deposits!)
      if (this.adapter.pollProgramSweeps !== undefined) {
        const progCursorKey = '__zkpay_program__';
        const rows: Array<{ last_signature: string | null }> = await this.ds.query(
          `SELECT last_signature FROM monitor_address_cursors WHERE network = $1 AND address = $2`,
          [this.network, progCursorKey],
        );
        const sinceSig = rows[0]?.last_signature ?? undefined;
        const progRes = await this.adapter.pollProgramSweeps(sinceSig, this.watch);
        if (
          progRes.finalizedTransfers.length > 0 ||
          progRes.finalizedSweepFacts.length > 0 ||
          progRes.newestFinalizedSignature !== undefined
        ) {
          await this.ds.transaction(async (mgr) => {
            await assertLeaseFence(mgr, lease);
            for (const t of progRes.finalizedTransfers) {
              const res = await upsertCandidateTransfer(mgr, {
                candidate: t,
                watch: this.watch,
                registry: this.registry,
                ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
                initialStatus: 'confirmed',
              });
              if (res.changed && res.digest !== null) {
                await applyTransition(mgr, res.digest, {
                  kind: 'transfer',
                  network: t.network,
                  txHash: t.txHash,
                  source: t.source,
                });
              }
            }
            if (progRes.finalizedSweepFacts.length > 0) {
              await applyFinalizedSweepFacts(mgr, progRes.finalizedSweepFacts, this.watch);
            }
            if (progRes.newestFinalizedSignature !== undefined) {
              await mgr.query(
                `
                INSERT INTO monitor_address_cursors (network, address, last_signature, last_polled_at, updated_at)
                VALUES ($1, $2, $3, now(), now())
                ON CONFLICT (network, address) DO UPDATE
                SET last_signature = EXCLUDED.last_signature,
                    last_polled_at = now(),
                    updated_at = now()
                `,
                [this.network, progCursorKey, progRes.newestFinalizedSignature],
              );
            }
          });
        }
        programSweepsPolled = true;
      }

      // 2. Hot tier: confirmed-gated signature poll (bounded to active checkouts)
      let polled = 0;
      if (this.watch instanceof WatchSetManager) {
        const dueHot = await this.watch.queryDueTierAddresses({
          network: this.network,
          tier: 'hot',
          minAgeMs: 0,
          limit: this.tierBatchLimit,
        });
        for (const entry of dueHot) {
          await this.persistPolledAddress(lease, entry.address, entry.lastSignature ?? undefined);
          polled += 1;
        }
      } else {
        const targets = new Set<string>();
        for (const wd of this.watch.hot()) {
          if (wd.network !== this.network) continue;
          targets.add(wd.deposit);
          for (const acc of wd.accounts) targets.add(acc.address);
        }
        for (const addr of targets) {
          const rows: Array<{ last_signature: string | null }> = await this.ds.query(
            `SELECT last_signature FROM monitor_address_cursors WHERE network = $1 AND address = $2`,
            [this.network, addr],
          );
          await this.persistPolledAddress(lease, addr, rows[0]?.last_signature ?? undefined);
          polled += 1;
        }
      }

      // 3. Warm & cold tiers: batched 100-account `getMultipleAccounts` -> only poll on balance delta!
      polled += await this.pollBalanceCheckedTier(lease, 'warm', this.warmPollIntervalMs);
      polled += await this.pollBalanceCheckedTier(lease, 'cold', this.coldPollIntervalMs);

      return { addressesPolled: polled, programSweepsPolled };
    } finally {
      this.polling = false;
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.loopTimer !== undefined) {
      clearTimeout(this.loopTimer);
      this.loopTimer = undefined;
    }
    if (this.leaseTimer !== undefined) {
      clearInterval(this.leaseTimer);
      this.leaseTimer = undefined;
    }
    if (this.lease !== null) {
      await releaseMonitorLease(this.ds, this.lease);
      this.lease = null;
    }
    await this.adapter.close?.();
  }
}
