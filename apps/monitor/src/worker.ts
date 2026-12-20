import { applyTransition } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import type { DataSource } from 'typeorm';
import type { BlockHeader, FamilyAdapter, SweepFact, WatchSet } from './families/adapter.js';
import {
  acquireOrRenewMonitorLease,
  applyFinalizedSweepFacts,
  assertLeaseFence,
  confirmUpToFinalHead,
  ingestCanonicalBlock,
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
  readonly startBlockNumber?: bigint;
  readonly prefundSenders?: ReadonlySet<string>;
}

/**
 * Single-writer fenced block follower (`MON-01`, `MON-02`, `SWP-05`):
 * - Acquires & renews `monitor_leases` (30s expiry, renewed every 10s).
 * - Walks gaplessly `cursor + 1`, retries null blocks, detects parent-hash mismatch,
 *   rewinds up to `reorgWindow` blocks, halts with `reorgTooDeep = true` if deeper or below finality,
 *   confirms behind final head, and writes finalized `SweepFact`s into `settlements`.
 */
export class BlockFollowerWorker {
  readonly network: string;
  readonly metrics: MonitorWorkerMetrics = {
    tipLagBlocks: 0,
    finalLagBlocks: 0,
    reorgCount: 0,
    reorgTooDeep: false,
    blocksIngested: 0,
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
  private readonly startBlockNumber: bigint | undefined;
  private readonly prefundSenders: ReadonlySet<string> | undefined;

  private lease: MonitorLease | null = null;
  private stopped = false;
  private haltedReason: string | null = null;
  private loopTimer: ReturnType<typeof setInterval> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;
  private stepping = false;

  constructor(options: BlockFollowerWorkerOptions) {
    this.adapter = options.adapter;
    this.network = options.adapter.network;
    this.ds = options.dataSource;
    this.watch = options.watch;
    this.registry = options.registry;
    this.holderId = options.holderId;
    const regNet = options.registry.getNetwork(this.network);
    this.reorgWindow = options.reorgWindow ?? regNet?.finality.reorgWindow ?? 64;
    this.pollIntervalMs = options.pollIntervalMs ?? 2_000;
    this.startBlockNumber = options.startBlockNumber;
    this.prefundSenders = options.prefundSenders;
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

    this.loopTimer = setInterval(() => {
      void this.stepOnce();
    }, this.pollIntervalMs);
    this.loopTimer.unref();

    await this.stepOnce();
  }

  private async renewLease(): Promise<MonitorLease | null> {
    if (this.stopped) return null;
    this.lease = await acquireOrRenewMonitorLease(this.ds, this.network, this.holderId);
    return this.lease;
  }

  /**
   * Executes one deterministic sync pass (acquires lease if needed, ingests available blocks
   * up to tip, handles any reorg, and confirms behind final head). Directly callable in tests.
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
      const finalRef = await this.adapter.finalHead();

      const cursorRows: Array<{
        tip_block: string;
        tip_hash: string;
        final_block: string;
      }> = await this.ds.query(
        `SELECT tip_block::text, tip_hash, final_block::text FROM monitor_cursors WHERE network = $1`,
        [this.network],
      );

      let cursorHeight: bigint;
      let cursorHash: string | null;
      let prevFinalHeight: bigint;

      if (cursorRows[0] === undefined) {
        const initHeight =
          this.startBlockNumber !== undefined
            ? this.startBlockNumber - 1n
            : tipRef.number > 0n
              ? tipRef.number - 1n
              : -1n;
        cursorHeight = initHeight;
        cursorHash = null;
        prevFinalHeight = initHeight >= 0n ? initHeight : 0n;
      } else {
        cursorHeight = BigInt(cursorRows[0].tip_block);
        cursorHash = cursorRows[0].tip_hash;
        prevFinalHeight = BigInt(cursorRows[0].final_block);
      }

      let advanced = 0;

      while (cursorHeight < tipRef.number && advanced < maxBlocksPerStep) {
        const nextHeight = cursorHeight + 1n;
        const header = await this.adapter.block(nextHeight);
        if (header === null) {
          // Null block response is retried, NEVER skipped or recorded empty (`MON-01`)
          this.metrics.nullBlockRetries += 1;
          break;
        }

        // Parent-hash continuity check -> reorg rewind if mismatched
        if (cursorHash !== null && header.parentHash.toLowerCase() !== cursorHash.toLowerCase()) {
          const rewound = await this.handleReorg(lease, cursorHeight, prevFinalHeight, header);
          if (!rewound.ok) {
            this.haltedReason = rewound.reason;
            this.metrics.reorgTooDeep = true;
            break;
          }
          cursorHeight = rewound.ancestorHeight;
          cursorHash = rewound.ancestorHash;
          this.metrics.reorgCount += 1;
          continue;
        }

        const candidates =
          this.adapter.scan !== undefined ? await this.adapter.scan(header, this.watch) : [];

        const { insertedTransfers } = await ingestCanonicalBlock(this.ds, {
          lease,
          header,
          candidates,
          watch: this.watch,
          registry: this.registry,
          ...(this.prefundSenders !== undefined ? { prefundSenders: this.prefundSenders } : {}),
          finalBlockNumber: prevFinalHeight,
        });

        this.metrics.blocksIngested += 1;
        this.metrics.transfersDetected += insertedTransfers;
        cursorHeight = header.number;
        cursorHash = header.hash;
        advanced += 1;
      }

      // Confirmation pass + finalized SweepFacts (`SWP-05`, strictly AT FINALITY only)
      const effectiveFinal = finalRef.number < cursorHeight ? finalRef.number : cursorHeight;
      if (effectiveFinal >= 0n && this.haltedReason === null) {
        const sweepFacts: SweepFact[] = [];
        if (this.adapter.sweepFacts !== undefined) {
          const sweepScanStart =
            cursorRows[0] === undefined && this.startBlockNumber !== undefined
              ? this.startBlockNumber
              : prevFinalHeight + 1n;
          const scanFrom = sweepScanStart <= effectiveFinal ? sweepScanStart : effectiveFinal + 1n;
          for (let h = scanFrom; h <= effectiveFinal; h += 1n) {
            const hdr = await this.adapter.block(h);
            if (hdr !== null) {
              const facts = await this.adapter.sweepFacts(hdr, this.watch);
              sweepFacts.push(...facts);
            }
          }
        }

        const { confirmedTransfers, recordedSettlements } = await confirmUpToFinalHead(this.ds, {
          lease,
          finalHeight: effectiveFinal,
          tipHeight: tipRef.number,
          finalizedSweepFacts: sweepFacts,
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
      // Reorg at or below finalized height is a critical finality-policy violation -> STOP & PAGE (`MON-01`)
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

  /** Audit-logged operator rescan (`MON-01`): rescans `[from, to]` idempotently. */
  async rescanRange(from: bigint, to: bigint): Promise<{ readonly scannedBlocks: number }> {
    let scanned = 0;
    const lease = await this.renewLease();
    if (lease === null) {
      throw new Error(`Unable to acquire monitor lease for rescan on ${this.network}`);
    }
    const finalRef = await this.adapter.finalHead();

    for (let h = from; h <= to; h += 1n) {
      const header = await this.adapter.block(h);
      if (header === null) continue;
      const candidates =
        this.adapter.scan !== undefined ? await this.adapter.scan(header, this.watch) : [];
      const isFinal = header.number <= finalRef.number;
      const facts =
        isFinal && this.adapter.sweepFacts !== undefined
          ? await this.adapter.sweepFacts(header, this.watch)
          : [];

      await this.ds.transaction(async (mgr) => {
        await assertLeaseFence(mgr, lease);
        for (const c of candidates) {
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
        if (facts.length > 0) {
          await applyFinalizedSweepFacts(mgr, facts, this.watch);
        }
      });
      scanned += 1;
    }

    return { scannedBlocks: scanned };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.loopTimer !== undefined) {
      clearInterval(this.loopTimer);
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
  }
}

export interface AddressPollerWorkerOptions {
  readonly adapter: FamilyAdapter;
  readonly dataSource: DataSource;
  readonly watch: WatchSet;
  readonly registry: RegistryClient;
  readonly holderId: string;
  readonly pollIntervalMs?: number;
  readonly prefundSenders?: ReadonlySet<string>;
}

/**
 * Single-writer fenced address-poller worker (used for Solana `MON-01`, `MON-07`).
 */
export class AddressPollerWorker {
  readonly network: string;
  private readonly adapter: FamilyAdapter;
  private readonly ds: DataSource;
  private readonly watch: WatchSet;
  private readonly registry: RegistryClient;
  private readonly holderId: string;
  private readonly pollIntervalMs: number;
  private readonly prefundSenders: ReadonlySet<string> | undefined;
  private lease: MonitorLease | null = null;
  private stopped = false;
  private loopTimer: ReturnType<typeof setInterval> | undefined;
  private leaseTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: AddressPollerWorkerOptions) {
    this.adapter = options.adapter;
    this.network = options.adapter.network;
    this.ds = options.dataSource;
    this.watch = options.watch;
    this.registry = options.registry;
    this.holderId = options.holderId;
    this.pollIntervalMs = options.pollIntervalMs ?? 5_000;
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

    this.loopTimer = setInterval(() => {
      void this.pollOnce();
    }, this.pollIntervalMs);
    this.loopTimer.unref();

    await this.pollOnce();
  }

  async pollOnce(): Promise<{ readonly addressesPolled: number }> {
    if (this.stopped || this.adapter.poll === undefined) {
      return { addressesPolled: 0 };
    }
    const lease = await acquireOrRenewMonitorLease(this.ds, this.network, this.holderId);
    this.lease = lease;
    if (lease === null) return { addressesPolled: 0 };

    const targets = new Set<string>();
    for (const wd of this.watch.all()) {
      if (wd.network !== this.network) continue;
      if (wd.tier === 'cold') continue;
      targets.add(wd.deposit);
      for (const acc of wd.accounts) {
        targets.add(acc.address);
      }
    }

    let polled = 0;
    for (const addr of targets) {
      const cursorRows: Array<{ last_signature: string | null }> = await this.ds.query(
        `SELECT last_signature FROM monitor_address_cursors WHERE network = $1 AND address = $2`,
        [this.network, addr],
      );
      const sinceSig = cursorRows[0]?.last_signature ?? undefined;
      const batch = await this.adapter.poll(addr, sinceSig, this.watch);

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
        if (batch.newestFinalizedSignature !== undefined) {
          await mgr.query(
            `
            INSERT INTO monitor_address_cursors (network, address, last_signature, updated_at)
            VALUES ($1, $2, $3, now())
            ON CONFLICT (network, address) DO UPDATE
            SET last_signature = EXCLUDED.last_signature, updated_at = now()
            `,
            [this.network, addr, batch.newestFinalizedSignature],
          );
        }
      });

      polled += 1;
    }

    return { addressesPolled: polled };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.loopTimer !== undefined) {
      clearInterval(this.loopTimer);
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
  }
}
