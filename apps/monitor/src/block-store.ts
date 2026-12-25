import { TransferEntity, applyTransitions, toByteaText, unwrapReturningRows } from '@app/db';
import type { RegistryClient } from '@zkpay/registry';
import { Any, type DataSource, type EntityManager } from 'typeorm';
import type { BlockHeader, CandidateTransfer, ScannedBlock, SweepFact } from './families/adapter.js';
import { matchCandidateTransfer } from './matcher.js';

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
];

export interface BlockId {
  readonly number: bigint;
  readonly hash: string;
}

export interface BlockStoreOptions {
  readonly network: string;
  readonly dataSource: DataSource;
  readonly registry: RegistryClient;
}

type TransferValues = Readonly<Record<string, string | null>>;

interface WrittenTransfer {
  readonly id: string;
  readonly previous_digest?: Buffer | null;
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
  constructor(private readonly options: BlockStoreOptions) {}

  /** Stores what a block holds as detected. It counts as paid once `confirm` proves the block final. */
  async save({ header, candidates, sweepFacts }: ScannedBlock): Promise<void> {
    const transfers = [
      ...candidates.map((candidate) => this.toArrival(header, candidate)),
      ...sweepFacts.map((sweep) => this.toSweep(header, sweep)),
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

  /** Lists the newest first, so blocks no node can prove do not hold up the others. */
  async listPendingBlocks(finalHeight: bigint, limit: number): Promise<BlockId[]> {
    const rows = await this.options.dataSource.query<{ number: string; hash: string }[]>(
      `SELECT block_number::text AS number, block_hash AS hash FROM transfers
       WHERE network = $1 AND status = 'detected' AND block_number <= $2::numeric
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
      const rows = unwrapReturningRows<WrittenTransfer & { direction: string; tx_hash: string }>(
        await manager.query(
          `UPDATE transfers
           SET status = $4,
               confirmed_at = CASE WHEN $4 = 'confirmed' THEN now() END
           WHERE network = $1 AND block_number = $2::numeric AND block_hash = $3
             AND status = 'detected'
           RETURNING id, direction, tx_hash`,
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
      return rows;
    });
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

  private toArrival(header: BlockHeader, candidate: CandidateTransfer): TransferValues {
    const { network, registry } = this.options;
    const { match, digest } = matchCandidateTransfer(candidate, network, registry);
    return {
      ...this.placeIn(header),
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

  private toSweep(header: BlockHeader, sweep: SweepFact): TransferValues {
    return {
      ...this.placeIn(header),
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

  private placeIn({ number, hash, time }: BlockHeader): TransferValues {
    return {
      network: this.options.network,
      block_number: number.toString(10),
      block_hash: hash,
      block_time: time.toISOString(),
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
  const values = BLOCK_COLUMNS.join(', ');
  return manager.query<WrittenTransfer[]>(
    `INSERT INTO transfers (${key}, ${values})
     SELECT ${key}, ${values} FROM jsonb_populate_recordset(NULL::transfers, $1::jsonb)
     ORDER BY ${key}
     ON CONFLICT (${key}) DO UPDATE
     SET (${values}) = (${BLOCK_COLUMNS.map((column) => `EXCLUDED.${column}`).join(', ')})
     WHERE transfers.status = 'dropped'
        OR (transfers.status = 'detected' AND transfers.block_hash <> EXCLUDED.block_hash)
     RETURNING id, old.digest AS previous_digest`,
    [JSON.stringify(transfers)],
  );
}
