import { applyTransition, invalidateCachedPayerProjection, unwrapReturningRows } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import type { Redis } from 'ioredis';
import type { DataSource, EntityManager } from 'typeorm';
import type { BlockHeader, CandidateTransfer, ScannedBlock, SweepFact } from './families/adapter.js';
import { matchCandidateTransfer } from './matcher.js';

export interface BlockId {
  readonly number: bigint;
  readonly hash: string;
}

/** Where the monitor stands. The hash is `null` when that block was not read. */
export interface Cursor {
  readonly number: bigint;
  readonly hash: string | null;
}

export interface BlockStoreOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryClient;
}

/** A transfer row as either kind of record fills it. */
interface TransferValues {
  readonly direction: 'in' | 'sweep';
  readonly txHash: string;
  readonly source: string;
  readonly depositBytes: Buffer;
  readonly from: string | null;
  readonly asset: string;
  readonly amount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo: string | null;
  readonly method: string;
  readonly role: string;
  readonly match: string | null;
  readonly digest: Buffer | null;
}

interface Outcome {
  readonly status: 'confirmed' | 'dropped';
  /** What becomes of our own transactions that made the sweeps in the block. */
  readonly operatorTxs: {
    readonly from: readonly string[];
    readonly to: string;
    readonly includedBlock: string | null;
  };
}

/** Everything one network's monitor writes. Storing the same block again changes nothing. */
export class BlockStore {
  /** `null` where finality is not a number of blocks. */
  private readonly confirmationsRequired: number | null;

  constructor(private readonly options: BlockStoreOptions) {
    const finality = options.registry.getNetwork(options.network)?.finality;
    this.confirmationsRequired =
      finality?.kind === 'depth' && typeof finality.value === 'number' ? finality.value : null;
  }

  async readCursor(): Promise<Cursor | undefined> {
    const [row] = await this.options.dataSource.query<{ number: string; hash: string }[]>(
      'SELECT tip_block::text AS number, tip_hash AS hash FROM monitor_cursors WHERE network = $1',
      [this.options.network],
    );
    return row && { number: BigInt(row.number), hash: row.hash === '' ? null : row.hash };
  }

  async saveCursor({ number, hash }: Cursor): Promise<void> {
    await this.options.dataSource.query(
      `INSERT INTO monitor_cursors (network, tip_block, tip_hash, final_block)
       VALUES ($1, $2::numeric, $3, $2::numeric)
       ON CONFLICT (network) DO UPDATE
       SET tip_block = EXCLUDED.tip_block, tip_hash = EXCLUDED.tip_hash, updated_at = now()`,
      [this.options.network, number.toString(10), hash ?? ''],
    );
  }

  /** Stores what a block holds as detected. It counts as paid once `confirm` proves the block final. */
  async save({ header, candidates, sweepFacts }: ScannedBlock): Promise<void> {
    const transfers = [
      ...candidates.map((candidate) => this.toIncoming(candidate)),
      ...sweepFacts.map(toSweep),
    ];
    if (transfers.length === 0) return;
    await this.change(async (manager) => {
      const changed: (Buffer | null)[] = [];
      for (const transfer of transfers) {
        changed.push(...(await this.upsert(manager, header, transfer)));
      }
      return changed;
    });
  }

  async oldestPendingHeight(): Promise<bigint | undefined> {
    const [row] = await this.options.dataSource.query<{ height: string | null }[]>(
      `SELECT min(block_number)::text AS height FROM transfers
       WHERE network = $1 AND status IN ('detected', 'confirming')`,
      [this.options.network],
    );
    return row?.height == null ? undefined : BigInt(row.height);
  }

  /** Lists the newest first, so blocks no node can prove do not hold up the others. */
  async listPendingBlocks(finalHeight: bigint, limit: number): Promise<BlockId[]> {
    const rows = await this.options.dataSource.query<{ number: string; hash: string }[]>(
      `SELECT block_number::text AS number, block_hash AS hash FROM transfers
       WHERE network = $1 AND status IN ('detected', 'confirming') AND block_number <= $2::numeric
       GROUP BY block_number, block_hash ORDER BY block_number DESC LIMIT $3`,
      [this.options.network, finalHeight.toString(10), limit],
    );
    return rows.map(({ number, hash }) => ({ number: BigInt(number), hash }));
  }

  /** Counts the transfers of a block that is proven final. */
  async confirm(block: BlockId): Promise<void> {
    await this.settle(block, {
      status: 'confirmed',
      operatorTxs: {
        from: ['signed', 'broadcast'],
        to: 'included',
        includedBlock: block.number.toString(10),
      },
    });
  }

  /** Takes back the transfers of a block that the final chain left out. */
  async drop(block: BlockId): Promise<void> {
    await this.settle(block, {
      status: 'dropped',
      operatorTxs: { from: ['included'], to: 'broadcast', includedBlock: null },
    });
  }

  private async settle(block: BlockId, outcome: Outcome): Promise<void> {
    const { status, operatorTxs } = outcome;
    await this.change(async (manager) => {
      const rows = unwrapReturningRows<{
        digest: Buffer | null;
        direction: string;
        tx_hash: string;
      }>(
        await manager.query(
          `UPDATE transfers
           SET status = $4,
               confirmed_at = CASE WHEN $4 = 'confirmed' THEN now() END,
               confirmations = CASE WHEN $4 = 'confirmed' THEN GREATEST(1, 1 - block_number + (
                 SELECT tip_block FROM monitor_cursors WHERE network = $1
               ))::int ELSE 0 END
           WHERE network = $1 AND block_number = $2::numeric AND block_hash = $3
             AND status IN ('detected', 'confirming')
           RETURNING digest, direction, tx_hash`,
          [this.options.network, block.number.toString(10), block.hash, status],
        ),
      );
      const sweeps = rows.filter(({ direction }) => direction === 'sweep');
      if (sweeps.length > 0) {
        await manager.query(
          `UPDATE operator_txs
           SET status = $4, included_block = $5::numeric, updated_at = now()
           WHERE network = $1 AND lower(tx_hash) = ANY($2::text[]) AND status = ANY($3::text[])`,
          [
            this.options.network,
            sweeps.map((row) => row.tx_hash.toLowerCase()),
            operatorTxs.from,
            operatorTxs.to,
            operatorTxs.includedBlock,
          ],
        );
      }
      return rows.map(({ digest }) => digest);
    });
  }

  /**
   * Runs `write` and moves the payments it returns to their next state, in one transaction. Payments
   * are locked in one order, so that two of these never wait for each other.
   */
  private async change(
    write: (manager: EntityManager) => Promise<readonly (Buffer | null)[]>,
  ): Promise<void> {
    const digests = await this.options.dataSource.transaction(async (manager) => {
      const written = await write(manager);
      const changed = [
        ...new Set(written.flatMap((digest) => (digest === null ? [] : [digest.toString('hex')]))),
      ].sort();
      for (const digest of changed) await applyTransition(manager, Buffer.from(digest, 'hex'));
      return changed;
    });
    for (const digest of digests) await invalidateCachedPayerProjection(this.options.redis, digest);
  }

  private toIncoming(candidate: CandidateTransfer): TransferValues {
    const { network, registry } = this.options;
    return {
      direction: 'in',
      txHash: candidate.txHash,
      source: candidate.source,
      depositBytes: candidate.payment.addressBytes,
      from: candidate.from ?? null,
      asset: candidate.asset,
      amount: candidate.amount,
      feeAmount: 0n,
      feeTo: null,
      method: candidate.method,
      ...matchCandidateTransfer(candidate, network, registry),
    };
  }

  /**
   * Inserts a transfer, or moves one that is not confirmed to the block it is in now. On another fork
   * a transaction can pay another amount, so everything is taken from the new block. Returns the
   * payments it belonged to and belongs to.
   */
  private async upsert(
    manager: EntityManager,
    header: BlockHeader,
    transfer: TransferValues,
  ): Promise<(Buffer | null)[]> {
    const rows = await manager.query<{ previous_digest: Buffer | null }[]>(
      `INSERT INTO transfers (
         network, direction, tx_hash, source, block_number, block_hash, block_time,
         deposit_bytes, from_address, asset, amount, fee_amount, fee_to, method,
         role, match, digest, confirmations_required, status, confirmations
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17,
         $18, 'detected', 0)
       ON CONFLICT (network, tx_hash, direction, source) DO UPDATE
       SET block_number = EXCLUDED.block_number,
           block_hash = EXCLUDED.block_hash,
           block_time = EXCLUDED.block_time,
           deposit_bytes = EXCLUDED.deposit_bytes,
           from_address = EXCLUDED.from_address,
           asset = EXCLUDED.asset,
           amount = EXCLUDED.amount,
           fee_amount = EXCLUDED.fee_amount,
           fee_to = EXCLUDED.fee_to,
           method = EXCLUDED.method,
           role = EXCLUDED.role,
           match = EXCLUDED.match,
           digest = EXCLUDED.digest,
           status = EXCLUDED.status,
           confirmations = EXCLUDED.confirmations
       WHERE transfers.status = 'dropped'
          OR (transfers.status IN ('detected', 'confirming')
              AND transfers.block_hash <> EXCLUDED.block_hash)
       RETURNING old.digest AS previous_digest`,
      [
        this.options.network,
        transfer.direction,
        transfer.txHash,
        transfer.source,
        header.number.toString(10),
        header.hash,
        header.time,
        transfer.depositBytes,
        transfer.from,
        transfer.asset,
        transfer.amount.toString(10),
        transfer.feeAmount.toString(10),
        transfer.feeTo,
        transfer.method,
        transfer.role,
        transfer.match,
        transfer.digest,
        this.confirmationsRequired,
      ],
    );
    return rows.flatMap(({ previous_digest: previous }) => [previous, transfer.digest]);
  }
}

function toSweep(fact: SweepFact): TransferValues {
  return {
    direction: 'sweep',
    txHash: fact.txHash,
    source: fact.source,
    depositBytes: fact.payment.addressBytes,
    from: fact.sweptBy ?? null,
    asset: fact.asset,
    amount: fact.merchantAmount,
    feeAmount: fact.feeAmount,
    feeTo: fact.feeTo ?? null,
    method: 'sweep',
    role: 'sweep',
    match: fact.kind,
    digest: fact.payment.digest,
  };
}
