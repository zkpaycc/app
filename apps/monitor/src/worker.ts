import { listMonitorRingBlocks } from '@app/db';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { BlockReader, minHeight, type WindowRead } from './block-reader.js';
import type {
  BlockHeader,
  BlockRef,
  FamilyAdapter,
  ScannedBlock,
  UnreadBlockError,
  WatchSet,
} from './families/adapter.js';
import {
  finalHashReader,
  highestSettled,
  listAncestry,
  proveFinal,
  topsOfRuns,
  type FinalBlock,
  type FinalityProof,
  type LinkedBlock,
  type StoredBlock,
} from './final-chain.js';
import { HeadProgress, type HeadPatience } from './head-progress.js';
import { LastingWarning } from './lasting-warning.js';
import { rescanFinalRange } from './rescanner.js';
import {
  acquireOrRenewMonitorLease,
  confirmFinalBlocks,
  ingestCanonicalBlock,
  listBlocksToProve,
  openCursor,
  releaseMonitorLease,
  restorePosition,
  rewindReorgToAncestor,
  skipBlocks,
  type KnownBlock,
  type MonitorCursor,
  type MonitorLease,
  type SavedCursor,
} from './store.js';

const TIP_PATIENCE: HeadPatience = { standstillMs: 60_000, warnAfterMs: 60_000 };
/** Ethereum moves its final head every 6.4 minutes, and later when an epoch is missed. */
const FINAL_HEAD_PATIENCE: HeadPatience = { standstillMs: 10 * 60_000, warnAfterMs: 30 * 60_000 };
/** Fewer than for a block nobody can read, as the payments that were read in it wait meanwhile. */
const MAX_PARTIAL_BLOCK_ATTEMPTS = 2;
/** A Solana node can list a block before it serves all of its transactions. */
const MIN_PARTIAL_BLOCK_AGE_MS = 15_000;
/** A node can take a few passes to have a new block, and may refuse a single request for a proof. */
const FIRST_REPORTED_PASS = 5;
const MAX_BLOCKS_BEHIND = 1_000n;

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
   * `depth` and `checkpoint` chains take the final height from the tip, without a request for it.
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
  /** Blocks the follower may be behind the tip before it jumps ahead (default `1_000`). */
  readonly maxBlocksBehind?: bigint;
  readonly startBlockNumber?: bigint;
  readonly prefundSenders?: ReadonlySet<string>;
  readonly useLiveStream?: boolean;
  readonly logger?: StructuredLogger;
}

/** The last block the follower has dealt with, moved along while a pass runs. */
type ChainPosition = { -readonly [K in keyof MonitorCursor]: MonitorCursor[K] } & {
  /** What this worker last read from Postgres or wrote there. */
  saved: SavedCursor;
};

const NOTHING_TO_PROVE: FinalityProof = { final: [], orphaned: [], unknown: [] };

interface ChainProgress {
  readonly advanced: number;
  /** The pass met a block that does not follow ours and could not tell which one is right. */
  readonly chainInDoubt: boolean;
}

interface FailedBlock {
  readonly attempts: number;
  readonly firstFailedMs: number;
}

type ForkPoint =
  | { readonly kind: 'found'; readonly block: KnownBlock }
  | { readonly kind: 'last-final' }
  | { readonly kind: 'unclear' }
  | { readonly kind: 'halt'; readonly reason: string };

function parentHeight(header: BlockHeader): bigint {
  return header.parentNumber ?? header.number - 1n;
}

function follows(header: BlockHeader, parentHash: string | null): boolean {
  return (
    parentHash === null ||
    header.parentHash.length === 0 ||
    header.parentHash.toLowerCase() === parentHash.toLowerCase()
  );
}

/** The first failure counts too, as a header may carry no time of its own or a wrong one. */
function mayStillFillUp({ time }: BlockHeader, firstFailedMs: number): boolean {
  return Date.now() - Math.min(time.getTime(), firstFailedMs) < MIN_PARTIAL_BLOCK_AGE_MS;
}

function isSameCursor(a: SavedCursor, b: SavedCursor): boolean {
  return a.height === b.height && a.hash === b.hash && a.finalHeight === b.finalHeight;
}

/**
 * Industry-scale single-writer fenced block follower (`MON-01`, `MON-02`, `SWP-05`):
 * - Acquires & renews atomic fenced leases in Redis (30s expiry, renewed every 10s).
 * - Checkpoints Postgres `monitor_cursors` immediately on every transfer/sweep/reorg and periodically
 *   on empty blocks. A restarted worker reads the blocks since the last checkpoint again.
 * - Keeps the headers of recent blocks in a reorg ring in Redis. Losing it makes the next rewind go
 *   back to the last final block instead of the fork point.
 * - Ingests batched windows (`adapter.fetchWindow`); unfinalized sweep facts enter unified
 *   `transfers (direction='sweep', status='detected')` alongside incoming deposits.
 * - Confirms a row only when its block is proven to be on the final chain (`proveFinal`). That
 *   takes one header each time the final head advances, and one more per gap in the chain.
 * - Walks gaplessly `cursor + 1` and unwinds reorgs, those deeper than `reorgWindow` to the last
 *   final block. Halts when that one was replaced.
 * - Jumps ahead when it is more than `maxBlocksBehind` blocks behind the tip.
 * - Poison-pill block protection: retries a failing block up to `maxBlockRetries` times across all
 *   providers; if a later block is readable (proving healthy providers, not an outage), advances
 *   past it.
 * - Never reads blocks it moved past again. The logs `monitor_block_skipped` and
 *   `monitor_jumped_ahead`, written first, are the only record of them. `rescanRange` can read them.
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
  private readonly reader: BlockReader;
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
  private readonly maxBlocksBehind: bigint;
  private readonly startBlockNumber: bigint | undefined;
  private readonly prefundSenders: ReadonlySet<string> | undefined;
  private readonly useLiveStream: boolean;
  private readonly logger: StructuredLogger;
  private readonly parentMismatch: LastingWarning;
  private readonly missingBlocks: LastingWarning;
  private readonly unreadBlock: LastingWarning;
  private readonly unknownFinalHead: LastingWarning;
  private readonly unprovenBlocks: LastingWarning;
  private readonly tipProgress: HeadProgress;
  private readonly finalProgress: HeadProgress;

  private lease: MonitorLease | null = null;
  private position: ChainPosition | null = null;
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
  private blocksSinceCheckpoint = 0;
  private hasUnconfirmedTransfers = true;
  private readonly failedBlocks = new Map<bigint, FailedBlock>();
  /** Rewinds because of an orphaned block since the final head last advanced. */
  private orphanRewinds = 0;

  constructor(options: BlockFollowerWorkerOptions) {
    this.adapter = options.adapter;
    this.reader = new BlockReader(options.adapter, options.watch);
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
    this.maxBlocksBehind = options.maxBlocksBehind ?? MAX_BLOCKS_BEHIND;
    this.startBlockNumber = options.startBlockNumber;
    this.prefundSenders = options.prefundSenders;
    this.useLiveStream = options.useLiveStream ?? true;
    this.logger = options.logger ?? createLogger('monitor');
    this.parentMismatch = new LastingWarning(this.logger, 'monitor_parent_mismatch');
    this.missingBlocks = new LastingWarning(this.logger, 'monitor_blocks_missing');
    this.unreadBlock = new LastingWarning(
      this.logger,
      'monitor_block_unread',
      FIRST_REPORTED_PASS,
    );
    this.unknownFinalHead = new LastingWarning(this.logger, 'monitor_final_head_unread');
    this.unprovenBlocks = new LastingWarning(
      this.logger,
      'monitor_blocks_unproven',
      FIRST_REPORTED_PASS,
    );
    this.tipProgress = new HeadProgress(
      new LastingWarning(this.logger, 'monitor_tip_stalled'),
      TIP_PATIENCE,
    );
    this.finalProgress = new HeadProgress(
      new LastingWarning(this.logger, 'monitor_final_head_stalled'),
      FINAL_HEAD_PATIENCE,
    );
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

      const position = await this.openPosition(lease, frame.header.number);
      if (frame.header.number <= position.height) return;

      const extendsLastRead = (header: BlockHeader): boolean =>
        parentHeight(header) <= position.height && follows(header, position.hash);

      if (parentHeight(frame.header) > position.height) {
        if (this.adapter.fetchWindow === undefined) return;
        const gapStart = position.height + 1n;
        const gapEnd = frame.header.number - 1n;
        const maxStreamGap = BigInt(Math.max(this.windowSize * 8, 128));
        if (gapEnd - gapStart + 1n > maxStreamGap) {
          this.metrics.tipLagBlocks = Number(frame.header.number - position.height);
          this.streamGapOverflow = true;
          this.streamAbort?.abort();
          return;
        }
        await this.watch.syncSinceLast?.();
        const chunkSpan = BigInt(this.windowSize);
        for (let c = gapStart; c <= gapEnd; c += chunkSpan) {
          const cEnd = minHeight(c + chunkSpan - 1n, gapEnd);
          const gapFrames = await this.adapter.fetchWindow(c, cEnd, this.watch);
          for (const gf of gapFrames) {
            if (gf === null || !extendsLastRead(gf.header)) return;
            await this.ingestFrame(lease, position, gf);
            this.metrics.blocksIngested += 1;
            this.metrics.tipLagBlocks = 0;
          }
        }
      }

      if (!extendsLastRead(frame.header)) return;

      const isCursorSaved = await this.ingestFrame(lease, position, frame);
      this.metrics.blocksIngested += 1;
      this.metrics.tipLagBlocks = 0;
      if (isCursorSaved) await this.confirmStreamed(lease, position);
    } finally {
      this.stepping = false;
    }
  }

  private async confirmStreamed(lease: MonitorLease, position: ChainPosition): Promise<void> {
    const tip = { number: position.height, hash: '' };
    const finalHead =
      this.adapter.streamIsFinalized !== false ? tip : await this.resolveFinalHead(tip, position);
    await this.confirmFinal(lease, position, finalHead, tip.number);
    this.reportFinalLag(finalHead, position);
  }

  private reportFinalLag(finalHead: BlockRef, { final }: ChainPosition): void {
    const unproven = finalHead.number - final.height;
    this.metrics.finalLagBlocks = Number(unproven > 0n ? unproven : 0n);
  }

  /** Stores a block on top of `position` and returns whether that saved the cursor in Postgres. */
  private async ingestFrame(
    lease: MonitorLease,
    position: ChainPosition,
    frame: ScannedBlock,
  ): Promise<boolean> {
    this.blocksSinceCheckpoint += 1;
    const checkpointNow = this.blocksSinceCheckpoint >= this.checkpointIntervalBlocks;

    const { insertedTransfers, bufferedSweeps, isCursorSaved } = await ingestCanonicalBlock(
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
        hasUnconfirmedTransfers: this.hasUnconfirmedTransfers,
        checkpointCursor: checkpointNow,
      },
    );
    if (insertedTransfers > 0 || bufferedSweeps > 0) this.hasUnconfirmedTransfers = true;

    position.height = frame.header.number;
    position.hash = frame.header.hash;
    if (isCursorSaved) this.markSaved(position);
    this.failedBlocks.delete(frame.header.number);
    this.parentMismatch.clear();
    this.unreadBlock.clear();
    this.metrics.transfersDetected += insertedTransfers;
    return isCursorSaved;
  }

  private markSaved(position: ChainPosition): void {
    const { height, hash, final } = position;
    position.saved = { height, hash, finalHeight: final.height };
    this.blocksSinceCheckpoint = 0;
  }

  private async isInRing({ height, hash }: KnownBlock): Promise<boolean> {
    const [block] = await listMonitorRingBlocks(this.redis, this.network, height, height);
    return block?.hash === hash;
  }

  /** The blocks from `from` up to the position the ring still has, and the position itself. */
  private async listStoredBlocks(position: ChainPosition, from: bigint): Promise<LinkedBlock[]> {
    const { height, hash } = position;
    const stored = (await listMonitorRingBlocks(this.redis, this.network, from, height)).map(
      (block) => ({
        height: BigInt(block.number),
        hash: block.hash,
        parentHash: block.parentHash,
      }),
    );
    const lacksPosition = hash !== null && !stored.some((block) => block.hash === hash);
    return lacksPosition ? [...stored, { height, hash, parentHash: '' }] : stored;
  }

  /** Confirms up to the final head, or rewinds when a stored block is not on the final chain. */
  private async confirmFinal(
    lease: MonitorLease,
    position: ChainPosition,
    finalHead: BlockRef,
    tipHeight: bigint,
  ): Promise<void> {
    if (!this.isActive()) return;
    const { proof, stored } = await this.proveStoredBlocks(position, finalHead);
    if (await this.rewindIfOrphaned(lease, position, proof, tipHeight)) return;
    if (proof.final.length === 0) return;

    const settled = highestSettled(proof, listAncestry(position, stored), position.final.height);
    if (settled !== undefined) this.orphanRewinds = 0;
    await this.confirmBlocks(lease, position, proof.final, settled ?? position.final, tipHeight);
  }

  /** Rows below the last final block are left over from before a jump. */
  private async proveStoredBlocks(
    position: ChainPosition,
    finalHead: BlockRef,
  ): Promise<{ readonly proof: FinalityProof; readonly stored: readonly LinkedBlock[] }> {
    const height = minHeight(finalHead.number, position.height);
    const firstOpen = position.final.height + 1n;
    if (height < firstOpen && !this.hasUnconfirmedTransfers) {
      return { proof: NOTHING_TO_PROVE, stored: [] };
    }
    const rows: StoredBlock[] = await listBlocksToProve(this.ds, this.network, height);
    if (height < firstOpen && rows.length === 0) return { proof: NOTHING_TO_PROVE, stored: [] };

    const lowest = rows.reduce((least, row) => minHeight(least, row.height), firstOpen);
    const stored = await this.listStoredBlocks(position, lowest);
    const open = stored.filter((block) => block.height >= firstOpen && block.height <= height);
    const proof = await proveFinal(
      finalHashReader(this.adapter, finalHead),
      [...rows, ...topsOfRuns(open)],
      stored.filter((block) => block.height <= height),
    );
    this.warnAboutUnprovenBlocks(proof);
    return { proof, stored };
  }

  private warnAboutUnprovenBlocks({ unknown: [lowest] }: FinalityProof): void {
    if (lowest === undefined) {
      this.unprovenBlocks.clear();
      return;
    }
    this.unprovenBlocks.report({
      network: this.network,
      block: lowest.height.toString(10),
      error: lowest.reason,
    });
  }

  private async rewindIfOrphaned(
    lease: MonitorLease,
    position: ChainPosition,
    { orphaned }: FinalityProof,
    tipHeight: bigint,
  ): Promise<boolean> {
    const [orphan] = orphaned;
    if (orphan === undefined) return false;
    this.logger.warn('monitor_orphaned_block_found', {
      network: this.network,
      block: orphan.height.toString(10),
      hash: orphan.hash,
    });
    this.orphanRewinds += 1;
    await this.rewindToFinal(lease, position, orphaned, tipHeight);
    return true;
  }

  /** A node can keep serving a block that the final chain has replaced, which leaves the chain in doubt. */
  private async settleDoubt(
    lease: MonitorLease,
    position: ChainPosition,
    finalHead: BlockRef,
    tipHeight: bigint,
  ): Promise<void> {
    if (!this.isActive()) return;
    const { proof } = await this.proveStoredBlocks(position, finalHead);
    await this.rewindIfOrphaned(lease, position, proof, tipHeight);
  }

  private async confirmBlocks(
    lease: MonitorLease,
    position: ChainPosition,
    blocks: readonly FinalBlock[],
    final: KnownBlock,
    tipHeight: bigint,
  ): Promise<void> {
    const { confirmedTransfers, recordedSettlements, remainingUnconfirmed } =
      await confirmFinalBlocks(this.ds, this.redis, {
        lease,
        blocks,
        final,
        position,
        tipHeight,
      });
    position.final = final;
    this.markSaved(position);
    this.hasUnconfirmedTransfers = remainingUnconfirmed > 0;
    this.metrics.transfersConfirmed += confirmedTransfers;
    this.metrics.settlementsRecorded += recordedSettlements;
  }

  private async renewLease(): Promise<MonitorLease | null> {
    if (this.stopped) return null;
    this.lease = await acquireOrRenewMonitorLease(this.redis, this.network, this.holderId);
    return this.lease;
  }

  /**
   * The position in memory counts while Postgres holds what this worker saved there. It does not after
   * another worker had the lease, or after a write whose answer got lost.
   */
  private async openPosition({ network }: MonitorLease, tipHeight: bigint): Promise<ChainPosition> {
    const saved = await openCursor(this.ds, network, this.startBlockNumber ?? tipHeight);
    if (this.position === null || !isSameCursor(this.position.saved, saved)) {
      this.position = { ...(await restorePosition(this.redis, network, saved)), saved };
      this.hasUnconfirmedTransfers = true;
      this.blocksSinceCheckpoint = 0;
    }
    return this.position;
  }

  private isTooFarBehind(height: bigint, tipHeight: bigint): boolean {
    return tipHeight - height > this.maxBlocksBehind;
  }

  /**
   * New payments matter more than old blocks, so a follower that is too far behind leaves them out.
   * That starts at the last final block: those read above it may be from a fork that lost. Returns
   * whether it moved, which it does not while no block near the tip can be read.
   */
  private async jumpAhead(
    lease: MonitorLease,
    position: ChainPosition,
    tipHeight: bigint,
  ): Promise<boolean> {
    const target = tipHeight - this.maxBlocksBehind;
    if (!(await this.reader.canReadBlockAfter(target, tipHeight))) return false;

    this.logger.warn('monitor_jumped_ahead', {
      network: this.network,
      from_block: (position.final.height + 1n).toString(10),
      to_block: target.toString(10),
      tip_block: tipHeight.toString(10),
    });
    await this.skipThrough(lease, position, target, { height: target, hash: null });
    return true;
  }

  private async skipThrough(
    lease: MonitorLease,
    position: ChainPosition,
    through: bigint,
    final: KnownBlock,
  ): Promise<void> {
    await skipBlocks(this.ds, this.redis, { lease, through, finalHeight: final.height });
    position.height = through;
    position.hash = null;
    position.final = final;
    this.markSaved(position);
    this.unreadBlock.clear();
  }

  /** Falls back to the last final head that is known, so nothing new is confirmed without one. */
  private async resolveFinalHead(tipRef: BlockRef, position: ChainPosition): Promise<BlockRef> {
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

    try {
      this.lastFinalRef = await this.adapter.finalHead(tipRef, this.finalProgress.expected);
      this.lastFinalReadMs = now;
      this.finalProgress.record(this.network, this.lastFinalRef.number);
      this.unknownFinalHead.clear();
      return this.lastFinalRef;
    } catch (err) {
      this.unknownFinalHead.report({
        network: this.network,
        error: err instanceof Error ? err.message : String(err),
      });
      const { height, hash } = position.final;
      return this.lastFinalRef ?? { number: height, hash: hash ?? '' };
    }
  }

  /** Moves past a block that cannot be read, or leaves it for the next pass. */
  private async handleBlockFailure(
    lease: MonitorLease,
    position: ChainPosition,
    failure: UnreadBlockError,
    tipHeight: bigint,
  ): Promise<'retry' | 'skipped'> {
    this.metrics.nullBlockRetries += 1;
    if (await this.shouldSkip(failure, tipHeight)) {
      await this.skipBlock(lease, position, failure);
      return 'skipped';
    }
    if (failure.blockNumber < tipHeight) {
      this.unreadBlock.report({
        network: this.network,
        block: failure.blockNumber.toString(10),
        error: failure.message,
      });
    }
    return 'retry';
  }

  /** Only a block that keeps failing while a later one can be read is the problem itself. */
  private async shouldSkip(failure: UnreadBlockError, tipHeight: bigint): Promise<boolean> {
    const { blockNumber, readable, hasMoreToRead, laterBlockRead } = failure;
    if (hasMoreToRead) return false;
    const { attempts, firstFailedMs } = this.recordFailure(blockNumber);

    const maxAttempts =
      readable === null
        ? this.maxBlockRetries
        : Math.min(this.maxBlockRetries, MAX_PARTIAL_BLOCK_ATTEMPTS);
    if (attempts < maxAttempts || blockNumber >= tipHeight) return false;
    if (readable !== null && mayStillFillUp(readable.header, firstFailedMs)) return false;
    return laterBlockRead || this.reader.canReadBlockAfter(blockNumber, tipHeight);
  }

  private recordFailure(blockNumber: bigint): FailedBlock {
    const earlier = this.failedBlocks.get(blockNumber);
    const failed = {
      attempts: (earlier?.attempts ?? 0) + 1,
      firstFailedMs: earlier?.firstFailedMs ?? Date.now(),
    };
    this.failedBlocks.set(blockNumber, failed);
    return failed;
  }

  /**
   * Nothing links a skipped block to the one below it. Without its entry in the ring, a reorg of that
   * one goes unnoticed, so the log names all blocks since the last final one.
   */
  private async skipBlock(
    lease: MonitorLease,
    position: ChainPosition,
    { blockNumber, readable, message }: UnreadBlockError,
  ): Promise<void> {
    const isLinked = position.hash === null || (await this.isInRing(position));
    const lastRead = isLinked ? position.height : position.final.height;
    this.logger.warn('monitor_block_skipped', {
      network: this.network,
      from_block: (lastRead + 1n).toString(10),
      to_block: blockNumber.toString(10),
      last_block_read_in_part: readable !== null,
      reason: message,
    });
    if (readable === null) await this.skipThrough(lease, position, blockNumber, position.final);
    else await this.ingestFrame(lease, position, readable);
    this.failedBlocks.delete(blockNumber);
    this.metrics.blocksFailed += 1;
  }

  /**
   * Executes one deterministic sync pass (acquires Redis lease, ingests available blocks in batched
   * windows up to tip, handles reorgs & poison-pill blocks, and confirms what is proven final).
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

      const tipRef = await this.adapter.tip(this.tipProgress.expected);
      this.tipProgress.record(this.network, tipRef.number);
      const position = await this.openPosition(lease, tipRef.number);
      if (this.isTooFarBehind(position.height, tipRef.number)) {
        await this.jumpAhead(lease, position, tipRef.number);
      }
      const finalRef = await this.resolveFinalHead(tipRef, position);

      const { advanced, chainInDoubt } = await this.followChain(
        lease,
        position,
        tipRef.number,
        maxBlocksPerStep,
      );
      if (chainInDoubt) await this.settleDoubt(lease, position, finalRef, tipRef.number);
      else await this.confirmFinal(lease, position, finalRef, tipRef.number);

      this.metrics.tipLagBlocks = Number(
        tipRef.number > position.height ? tipRef.number - position.height : 0n,
      );
      this.reportFinalLag(finalRef, position);

      const readsTheSameBlocksAgain = this.orphanRewinds > 1;
      return { advanced: readsTheSameBlocksAgain ? 0 : advanced };
    } finally {
      this.stepping = false;
    }
  }

  /** Moves `position` towards the tip and tells how many blocks it dealt with. */
  private async followChain(
    lease: MonitorLease,
    position: ChainPosition,
    tipHeight: bigint,
    maxBlocks: number,
  ): Promise<ChainProgress> {
    const windowSize = BigInt(this.windowSize);
    let span = windowSize;
    let advanced = 0;

    while (position.height < tipHeight && advanced < maxBlocks) {
      const budget = BigInt(maxBlocks - advanced);
      const reach = span > windowSize ? span : minHeight(span, budget);
      const windowEnd = minHeight(position.height + reach, tipHeight);

      let read: WindowRead;
      try {
        read = await this.reader.readWindow(position.height + 1n, windowEnd);
      } catch (err) {
        this.logger.warn('monitor_window_unread', {
          network: this.network,
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }

      const { ingested, outcome } = await this.ingestFrames(
        lease,
        position,
        read.frames,
        tipHeight,
      );
      advanced += ingested;
      if (ingested > 0) this.missingBlocks.clear();
      if (outcome === 'stopped') return { advanced, chainInDoubt: true };
      if (outcome === 'rewound') continue;

      if (read.failure !== null) {
        const { readable } = read.failure;
        const replacesLast =
          readable !== null &&
          parentHeight(readable.header) <= position.height &&
          !follows(readable.header, position.hash);
        if (replacesLast) {
          if (await this.resolveReorg(lease, position, readable.header, tipHeight)) continue;
          return { advanced, chainInDoubt: true };
        }
        const decision = await this.handleBlockFailure(lease, position, read.failure, tipHeight);
        if (decision === 'retry') break;
        advanced += 1;
      } else if (read.frames.length === 0) {
        // Either every height so far was skipped or the node lags. Only a later block can tell.
        if (windowEnd === tipHeight) {
          this.warnAboutMissingBlocks(position, tipHeight);
          break;
        }
        span *= 2n;
        continue;
      }
      span = windowSize;
    }
    return { advanced, chainInDoubt: false };
  }

  private warnAboutMissingBlocks({ height }: ChainPosition, tipHeight: bigint): void {
    if (tipHeight - height <= BigInt(this.windowSize)) return;
    this.missingBlocks.report({
      network: this.network,
      from_block: (height + 1n).toString(10),
      tip_block: tipHeight.toString(10),
    });
  }

  private async ingestFrames(
    lease: MonitorLease,
    position: ChainPosition,
    frames: readonly ScannedBlock[],
    tipHeight: bigint,
  ): Promise<{ readonly ingested: number; readonly outcome: 'done' | 'rewound' | 'stopped' }> {
    let ingested = 0;
    for (const frame of frames) {
      if (!follows(frame.header, position.hash)) {
        const rewound = await this.resolveReorg(lease, position, frame.header, tipHeight);
        return { ingested, outcome: rewound ? 'rewound' : 'stopped' };
      }

      await this.ingestFrame(lease, position, frame);
      this.metrics.blocksIngested += 1;
      ingested += 1;
    }
    return { ingested, outcome: 'done' };
  }

  /**
   * Handles a block that does not build on `position`. Returns whether `position` moved back to a
   * block that is still on the chain.
   */
  private async resolveReorg(
    lease: MonitorLease,
    position: ChainPosition,
    header: BlockHeader,
    tipHeight: bigint,
  ): Promise<boolean> {
    const forkPoint = await this.findForkPoint(position);
    if (forkPoint.kind === 'halt') this.halt(forkPoint.reason);
    if (forkPoint.kind === 'unclear') this.warnParentMismatch(position, header);
    if (forkPoint.kind === 'last-final') return this.rewindToFinal(lease, position, [], tipHeight);
    if (forkPoint.kind !== 'found') return false;
    await this.rewindTo(lease, position, forkPoint.block, []);
    return true;
  }

  /**
   * Returns whether it went back. From a final block too far behind the tip, the next pass would jump
   * over payments that were already seen, so it goes back only as far as that jump leads.
   */
  private async rewindToFinal(
    lease: MonitorLease,
    position: ChainPosition,
    orphaned: readonly StoredBlock[],
    tipHeight: bigint,
  ): Promise<boolean> {
    const isTooFar = this.isTooFarBehind(position.final.height, tipHeight);
    if (isTooFar && !(await this.jumpAhead(lease, position, tipHeight))) return false;
    await this.rewindTo(lease, position, position.final, orphaned);
    return true;
  }

  private async rewindTo(
    lease: MonitorLease,
    position: ChainPosition,
    ancestor: KnownBlock,
    orphaned: readonly StoredBlock[],
  ): Promise<void> {
    await rewindReorgToAncestor(this.ds, this.redis, { lease, ancestor, orphaned });
    position.height = ancestor.height;
    position.hash = ancestor.hash;
    this.markSaved(position);
    this.parentMismatch.clear();
    this.metrics.reorgCount += 1;
  }

  private warnParentMismatch(position: ChainPosition, header: BlockHeader): void {
    this.parentMismatch.report({
      network: this.network,
      block: header.number.toString(10),
      parent_hash: header.parentHash,
      last_hash: position.hash,
    });
  }

  private halt(reason: string): void {
    this.haltedReason = reason;
    this.metrics.reorgTooDeep = true;
    this.logger.error('monitor_halted', { network: this.network, reason });
  }

  /**
   * Looks for the highest block we read that the node still has. When more than `reorgWindow` of them
   * were replaced, or none is left, it is the last final block, which only a violation of finality can
   * replace. While the node has our newest block, or answers for none, the sources disagree or lag,
   * and the next pass tries again. A request that fails says nothing about the chain.
   */
  private async findForkPoint(position: ChainPosition): Promise<ForkPoint> {
    const stored = await this.listStoredBlocks(position, position.final.height + 1n);
    let replaced = 0;
    let unanswered = 0;
    for (const block of listAncestry(position, stored)) {
      const current = await this.adapter.block(block.height).catch(() => null);
      if (current?.hash === block.hash) {
        return block.height === position.height ? { kind: 'unclear' } : { kind: 'found', block };
      }
      if (current === null) unanswered += 1;
      else replaced += 1;
      if (unanswered > this.reorgWindow) return { kind: 'unclear' };
      if (replaced > this.reorgWindow) break;
    }

    const { final } = position;
    if (final.hash !== null) {
      const finalHash = await this.readFinalHash(final.height).catch(() => undefined);
      if (finalHash === undefined) return { kind: 'unclear' };
      if (finalHash !== final.hash) {
        return {
          kind: 'halt',
          reason: `Reorg crossed final_block_number (${final.height.toString(10)}) on ${this.network}`,
        };
      }
    }
    const standsOnFinal = position.height === final.height && position.hash === final.hash;
    return { kind: standsOnFinal ? 'unclear' : 'last-final' };
  }

  private async readFinalHash(height: bigint): Promise<string | null | undefined> {
    if (this.adapter.finalBlockHash !== null) return this.adapter.finalBlockHash(height);
    return (await this.adapter.block(height))?.hash;
  }

  /**
   * Reads `[from, to]` for an operator (`MON-01`), as when a log says that they were skipped. Only
   * final heights are allowed: the follower reads the others itself, and a row found above its position
   * would hide the same transaction from it in the block a reorg moves that to.
   */
  async rescanRange(from: bigint, to: bigint): Promise<{ readonly scannedBlocks: number }> {
    const lease = await this.renewLease();
    if (lease === null) {
      throw new Error(`Unable to acquire monitor lease for rescan on ${this.network}`);
    }
    return rescanFinalRange(
      {
        adapter: this.adapter,
        reader: this.reader,
        dataSource: this.ds,
        redis: this.redis,
        watch: this.watch,
        registry: this.registry,
        prefundSenders: this.prefundSenders,
        windowSize: this.windowSize,
      },
      lease,
      { from, to },
    );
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
