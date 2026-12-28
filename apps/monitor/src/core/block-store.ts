import { TransferEntity, applyTransitions, toByteaText, unwrapReturningRows } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import { Any, type DataSource, type EntityManager } from 'typeorm';
import type { BlockHeader, BlockId } from './adapter.js';
import type { CandidateTransfer, MatchedBlock, SweepFact } from './block-processor.js';
import { isListed, matchCandidateTransfer } from './matcher.js';
import { leaveOutExcessUnknownAssets } from './unknown-assets.js';

const KEY_COLUMNS = ['network', 'tx_hash', 'direction', 'source'];
/** Taken from the block a transfer is in now, as on another fork it can pay another amount. */
const BLOCK_COLUMNS = [
  'block_number',
  'block_hash',
  'block_time',
  'deposit_bytes',
  'from_address',
  'asset',
  'amount',
  'fee_amount',
  'fee_to',
  'method',
  'match',
  'digest',
  'status',
  'detected_at',
];
const PAYMENT_COLUMNS = ['merchant_id', 'livemode'];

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

type Place = Readonly<Record<string, string>>;

interface WrittenTransfer {
  readonly id: string;
  readonly previous_digest?: Buffer | null;
}

/** Everything one network's monitor writes. Storing the same block again changes nothing. */
export class BlockStore {
  constructor(private readonly options: BlockStoreOptions) {}

  /**
   * Stores what a block holds as detected. It counts as paid once `confirm` proves the block final.
   * A transaction that is in blocks of two forks belongs to the one with the later `readAt`.
   */
  async save({ header, candidates, sweepFacts }: MatchedBlock, readAt: Date): Promise<void> {
    const { dataSource, registry } = this.options;
    const place = this.placeOf(header, readAt);
    const arrivals = candidates.map((candidate) => this.toArrival(place, candidate));
    const sweeps = sweepFacts.filter(({ asset }) => isListed(asset, registry));
    const transfers = [
      ...(await leaveOutExcessUnknownAssets(dataSource, arrivals)),
      ...sweeps.map((sweep) => this.toSweep(place, sweep)),
    ];
    if (transfers.length === 0) return;
    await this.change((manager) => upsert(manager, transfers));
  }

  async oldestPendingHeight(): Promise<bigint | undefined> {
    const [row] = await this.options.dataSource.query<{ height: string | null }[]>(
      `SELECT min(block_number)::text AS height FROM transfers
       WHERE network = $1 AND status = 'detected'`,
      [this.options.network],
    );
    return row?.height == null ? undefined : BigInt(row.height);
  }

  /** Pages of blocks up to `height`, the newest first. */
  async *pendingBlocks(height: bigint): AsyncGenerator<readonly BlockId[]> {
    let below = height + 1n;
    let blocks: readonly BlockId[];
    do {
      const rows = await this.options.dataSource.query<{ number: string; hash: string }[]>(
        `SELECT block_number::text AS number, block_hash AS hash FROM transfers
         WHERE network = $1 AND status = 'detected' AND block_number < $2::numeric
         GROUP BY block_number, block_hash ORDER BY transfers.block_number DESC LIMIT $3`,
        [this.options.network, below.toString(10), PAGE_SIZE],
      );
      blocks = rows.map(({ number, hash }) => ({ number: BigInt(number), hash }));
      yield blocks;
      below = blocks.at(-1)?.number ?? 0n;
    } while (blocks.length === PAGE_SIZE);
  }

  async confirm(block: BlockId): Promise<void> {
    await this.settle(block, 'confirmed');
  }

  async drop(block: BlockId): Promise<void> {
    await this.settle(block, 'dropped');
  }

  private async settle(block: BlockId, status: 'confirmed' | 'dropped'): Promise<void> {
    await this.change(async (manager) =>
      unwrapReturningRows<WrittenTransfer>(
        await manager.query(
          `UPDATE transfers
           SET status = $4,
               confirmed_at = CASE WHEN $4 = 'confirmed' THEN now() END
           WHERE network = $1 AND block_number = $2::numeric AND block_hash = $3
             AND status = 'detected'
           RETURNING id`,
          [this.options.network, block.number.toString(10), block.hash, status],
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
      direction: 'in',
      tx_hash: candidate.txHash,
      source: candidate.source,
      deposit_bytes: toByteaText(candidate.payment.addressBytes),
      from_address: candidate.from ?? null,
      asset: candidate.asset,
      amount: candidate.amount.toString(10),
      fee_amount: '0',
      method: candidate.method,
      match,
      digest: digest === null ? null : toByteaText(digest),
    };
  }

  private toSweep(place: Place, sweep: SweepFact): TransferValues {
    return {
      ...place,
      direction: 'sweep',
      tx_hash: sweep.txHash,
      source: sweep.source,
      deposit_bytes: toByteaText(sweep.payment.addressBytes),
      from_address: sweep.sweptBy ?? null,
      asset: sweep.asset,
      amount: sweep.merchantAmount.toString(10),
      fee_amount: sweep.feeAmount.toString(10),
      fee_to: sweep.feeTo ?? null,
      method: 'sweep',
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

/** In one order, so that two blocks with the same transactions never wait for each other. */
function upsert(
  manager: EntityManager,
  transfers: readonly TransferValues[],
): Promise<WrittenTransfer[]> {
  const key = KEY_COLUMNS.join(', ');
  const values = [...BLOCK_COLUMNS, ...PAYMENT_COLUMNS];
  const columnsOf = (from: string, columns: readonly string[]) =>
    columns.map((column) => `${from}.${column}`).join(', ');
  return manager.query<WrittenTransfer[]>(
    `INSERT INTO transfers (${key}, ${values.join(', ')})
     SELECT ${columnsOf('t', [...KEY_COLUMNS, ...BLOCK_COLUMNS])}, ${columnsOf('p', PAYMENT_COLUMNS)}
     FROM jsonb_populate_recordset(NULL::transfers, $1::jsonb) AS t
     LEFT JOIN payments AS p USING (digest)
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
