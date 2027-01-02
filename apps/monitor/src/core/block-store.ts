import { TransferEntity, applyTransitions, toByteaText, unwrapReturningRows } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import { Any, type DataSource, type EntityManager } from 'typeorm';
import type { BlockHeader, BlockId } from './adapter.js';
import type {
  CandidateTransfer,
  MatchedBlock,
  MatchedMoves,
  SweepFact,
} from './block-processor.js';
import { isListed, matchCandidateTransfer } from './matcher.js';
import { toArrivalMove, toSweepMove, type Move } from './moves.js';
import type { CheckedBlock } from './transaction-check.js';
import { leaveOutExcessUnknownAssets } from './unknown-assets.js';

const KEY_COLUMNS = ['network', 'tx_hash', 'direction', 'source'];
const BLOCK_COLUMNS = [
  'block_number',
  'block_hash',
  'block_time',
  'deposit_bytes',
  'from_address',
  'asset',
  'amount',
  'fee_amount',
  'match',
  'digest',
  'status',
  'detected_at',
];

const MOVE_COLUMNS = `
  id, tx_hash AS "txHash", CASE direction WHEN 'in' THEN 'arrival' ELSE match END AS kind, source,
  encode(deposit_bytes, 'hex') AS deposit, from_address AS "from", asset, amount::text,
  fee_amount::text AS fee`;

const PAGE_SIZE = 100;

export interface BlockStoreOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly registry: RegistryClient;
}

interface TransferValues {
  readonly match: string;
  readonly tx_hash: string;
  readonly source: string;
  readonly deposit_bytes: string;
  readonly [column: string]: string | null;
}

interface PendingBlockRow {
  readonly number: string;
  readonly hash: string;
  readonly time: Date;
}

export interface StoredMove extends Move {
  readonly id: string;
}

type Place = Readonly<Record<string, string>>;

interface WrittenTransfer {
  readonly id: string;
  readonly previous_digest?: Buffer | null;
}

export class BlockStore {
  constructor(private readonly options: BlockStoreOptions) {}

  /** Before anybody is asked about them, as strangers can send a deposit anything. */
  async leaveOutUnwanted({ candidates, sweepFacts }: MatchedMoves): Promise<MatchedMoves> {
    const { dataSource, network, registry } = this.options;
    const isUnknown = (candidate: CandidateTransfer): boolean =>
      matchCandidateTransfer(candidate, network, registry).match === 'unknown_asset';
    return {
      candidates: await leaveOutExcessUnknownAssets({
        dataSource,
        network,
        candidates,
        isUnknown,
      }),
      sweepFacts: sweepFacts.filter(({ asset }) => isListed(asset, registry)),
    };
  }

  /** A transaction that is in blocks of two forks belongs to the one with the later `readAt`. */
  async save({ header, candidates, sweepFacts }: MatchedBlock, readAt: Date): Promise<void> {
    const place = this.placeOf(header, readAt);
    const transfers = [
      ...candidates.map((candidate) => this.toArrival(place, candidate)),
      ...sweepFacts.map((sweep) => this.toSweep(place, sweep)),
    ];
    if (transfers.length === 0) return;
    await this.change((manager) => upsert(manager, transfers));
  }

  async hasPending(): Promise<boolean> {
    const rows = await this.options.dataSource.query<object[]>(
      `SELECT FROM transfers WHERE network = $1 AND status = 'detected' LIMIT 1`,
      [this.options.network],
    );
    return rows.length > 0;
  }

  async *pendingBlocks(height: bigint): AsyncGenerator<readonly CheckedBlock[]> {
    if (height < 0n) return;
    let below = height + 1n;
    let blocks: readonly CheckedBlock[];
    do {
      const rows = await this.options.dataSource.query<PendingBlockRow[]>(
        `SELECT block_number::text AS number, block_hash AS hash, block_time AS time FROM transfers
         WHERE network = $1 AND status = 'detected' AND block_number < $2::numeric
         GROUP BY block_number, block_hash, block_time
         ORDER BY transfers.block_number DESC LIMIT $3`,
        [this.options.network, below.toString(10), PAGE_SIZE],
      );
      blocks = rows.map(({ number, ...block }) => ({ number: BigInt(number), ...block }));
      yield blocks;
      below = blocks.at(-1)?.number ?? 0n;
    } while (blocks.length === PAGE_SIZE);
  }

  pendingMoves({ number, hash }: BlockId): Promise<readonly StoredMove[]> {
    return this.options.dataSource.query(
      `SELECT ${MOVE_COLUMNS} FROM transfers
       WHERE network = $1 AND block_number = $2::numeric AND block_hash = $3
         AND status = 'detected'`,
      [this.options.network, number.toString(10), hash],
    );
  }

  storedMoves({ hash }: BlockId, txHashes: readonly string[]): Promise<readonly StoredMove[]> {
    return this.options.dataSource.query(
      `SELECT ${MOVE_COLUMNS} FROM transfers
       WHERE network = $1 AND tx_hash = ANY($2) AND block_hash = $3 AND status <> 'dropped'`,
      [this.options.network, txHashes, hash],
    );
  }

  /** Leaves out a transfer that is in another block by now. */
  async settle(
    block: BlockId,
    status: 'confirmed' | 'dropped',
    moves: readonly StoredMove[],
  ): Promise<void> {
    if (moves.length === 0) return;
    await this.change(async (manager) =>
      unwrapReturningRows<WrittenTransfer>(
        await manager.query(
          `UPDATE transfers
           SET status = $3,
               confirmed_at = CASE WHEN $3 = 'confirmed' THEN now() END
           WHERE id = ANY($1) AND block_hash = $2 AND status = 'detected'
           RETURNING id`,
          [moves.map(({ id }) => id), block.hash, status],
        ),
      ),
    );
  }

  private async change(
    write: (manager: EntityManager) => Promise<readonly WrittenTransfer[]>,
  ): Promise<void> {
    await this.options.dataSource.transaction(async (manager) => {
      const written = await write(manager);
      if (written.length === 0) return;
      const transfers = await manager.find(TransferEntity, {
        where: { id: Any(written.map(({ id }) => id)) },
        order: { direction: 'ASC', id: 'ASC' },
      });
      const digests = [
        ...written.map((transfer) => transfer.previous_digest),
        ...transfers.map(({ digest }) => digest),
      ];
      await applyTransitions(
        manager,
        digests.filter((digest) => digest != null),
        transfers,
      );
    });
  }

  private toArrival(place: Place, candidate: CandidateTransfer): TransferValues {
    const { network, registry } = this.options;
    const { match, digest } = matchCandidateTransfer(candidate, network, registry);
    return {
      ...place,
      ...toMoveColumns(toArrivalMove(candidate)),
      match,
      digest: digest === null ? null : toByteaText(digest),
    };
  }

  private toSweep(place: Place, sweep: SweepFact): TransferValues {
    return {
      ...place,
      ...toMoveColumns(toSweepMove(sweep)),
      match: sweep.kind,
      digest: toByteaText(sweep.payment.digest),
    };
  }

  private placeOf({ number, hash, time }: BlockHeader, readAt: Date): Place {
    return {
      network: this.options.network,
      block_number: number.toString(10),
      block_hash: hash,
      block_time: time.toISOString(),
      detected_at: readAt.toISOString(),
      status: 'detected',
    };
  }
}

/** What `MOVE_COLUMNS` reads back. */
function toMoveColumns({ txHash, kind, source, deposit, from, asset, amount, fee }: Move) {
  return {
    direction: kind === 'arrival' ? 'in' : 'sweep',
    tx_hash: txHash,
    source,
    deposit_bytes: `\\x${deposit}`,
    from_address: from,
    asset,
    amount,
    fee_amount: fee,
  };
}

/** In one order, so that two blocks with the same transactions never wait for each other. */
function upsert(
  manager: EntityManager,
  transfers: readonly TransferValues[],
): Promise<WrittenTransfer[]> {
  const key = KEY_COLUMNS.join(', ');
  const values = BLOCK_COLUMNS;
  const columnsOf = (from: string, columns: readonly string[]) =>
    columns.map((column) => `${from}.${column}`).join(', ');
  return manager.query<WrittenTransfer[]>(
    `INSERT INTO transfers (${key}, ${values.join(', ')})
     SELECT ${columnsOf('t', [...KEY_COLUMNS, ...values])}
     FROM jsonb_populate_recordset(NULL::transfers, $1::jsonb) AS t
     ORDER BY ${columnsOf('t', KEY_COLUMNS)}
     ON CONFLICT (${key}) DO UPDATE
     SET (${values.join(', ')}) = (${columnsOf('EXCLUDED', values)})
     WHERE transfers.status = 'dropped'
        OR (transfers.status = 'detected' AND transfers.block_hash <> EXCLUDED.block_hash
            AND transfers.detected_at <= EXCLUDED.detected_at)
     RETURNING id, old.digest AS previous_digest`,
    [JSON.stringify(transfers)],
  );
}
