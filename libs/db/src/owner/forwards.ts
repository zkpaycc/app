import type { EntityManager } from 'typeorm';
import { PaymentEntity, TransferEntity } from '../entities/index.js';
import {
  PLACE_TIME,
  conditionsFor,
  readableModes,
  rowsOfGroup,
  startOfEachGroup,
  toPage,
  toPlaceTime,
  type GroupedRows,
  type Page,
  type PageRequest,
  type Place,
} from './pages.js';
import type { OwnerScope } from './scope.js';

export interface ForwardFilter {
  readonly livemode?: boolean | undefined;
  readonly network?: string | undefined;
  readonly assets?: readonly string[] | undefined;
  readonly from?: Date | undefined;
  readonly before?: Date | undefined;
}

export interface ForwardedPayment {
  readonly idBytes: Buffer;
  readonly digest: Buffer;
  readonly ref: string;
  readonly referenceId: string | null;
  readonly netAmount: string;
  readonly feeAmount: string;
}

export interface ForwardPlace extends Pick<Place, 'time'> {
  readonly txHash: string;
  readonly asset: string;
  readonly destination: string;
}

/** What one transaction brought to one wallet in one asset. */
export interface OwnerForward extends ForwardPlace {
  readonly blockTime: Date;
  readonly sweptBy: string | null;
  readonly payments: ForwardedPayment[];
}

type ForwardedRow = Omit<OwnerForward, 'payments'> & ForwardedPayment;

const IS_FORWARD = `r.match = 'swept' AND r.status = 'confirmed'`;

const SWEEPS: GroupedRows = { table: 'transfers', groups: ['asset'], only: IS_FORWARD };

/**
 * The wallet that a sweep paid, on the network of the sweep. That can be another network than the one
 * of the payment, because the deposit address and the wallet exist on every network of a family.
 */
const SWEPT_TO = `r.network || substr(p.destination_caip10, length(p.network) + 1)`;

/** One more because the page before can end inside the first, and one to see whether the list goes on. */
const EXTRA_TRANSACTIONS = 2;

const IS_AFTER = `(r.block_time, r.tx_hash, r.asset, ${SWEPT_TO})
  < (${PLACE_TIME}, :placeTxHash, :placeAsset, :placeDestination)`;

/** Without the wallet, which the index does not have, so the transaction of the place itself stays in. */
const CAN_BE_AFTER = `(r.block_time, r.tx_hash, r.asset) <= (${PLACE_TIME}, :placeTxHash, :placeAsset)`;

const COLUMNS = [
  `${toPlaceTime('r.block_time')} AS time`,
  'r.tx_hash AS "txHash"',
  'r.asset AS asset',
  `${SWEPT_TO} AS destination`,
  'r.block_time AS "blockTime"',
  'min(r.from_address) AS "sweptBy"',
  'p.id_bytes AS "idBytes"',
  'p.digest AS digest',
  'p.ref AS ref',
  'p.reference_id AS "referenceId"',
  'sum(r.amount)::text AS "netAmount"',
  'sum(r.fee_amount)::text AS "feeAmount"',
];

export async function listOwnerForwards(
  manager: EntityManager,
  scope: OwnerScope,
  filter: ForwardFilter,
  { limit, after }: PageRequest<ForwardPlace>,
): Promise<Page<OwnerForward, ForwardPlace>> {
  const rows = await manager
    .createQueryBuilder(TransferEntity, 'r')
    .innerJoin(PaymentEntity, 'p', 'p.digest = r.digest')
    .select(COLUMNS)
    .where(`r.merchant_id = :merchantId AND r.livemode = ANY(:modes) AND ${IS_FORWARD}`)
    .andWhere(`(r.asset, r.block_time, r.tx_hash) IN (${newestTransactions(filter, after)})`)
    .andWhere(after === undefined ? 'true' : IS_AFTER)
    .groupBy('r.network, r.asset, r.block_time, r.tx_hash, p.digest')
    .orderBy('r.block_time', 'DESC')
    .addOrderBy('r.tx_hash', 'DESC')
    .addOrderBy('r.asset', 'DESC')
    .addOrderBy(SWEPT_TO, 'DESC')
    .addOrderBy('p.digest', 'ASC')
    .setParameters({
      ...filter,
      merchantId: scope.merchantId,
      modes: readableModes(scope, filter.livemode),
      transactions: limit + EXTRA_TRANSACTIONS,
      placeTime: after?.time,
      placeTxHash: after?.txHash,
      placeAsset: after?.asset,
      placeDestination: after?.destination,
    })
    .getRawMany<ForwardedRow>();
  const forwards = toForwards(rows);
  const places = forwards.map(({ time, txHash, asset, destination }) => ({
    time,
    txHash,
    asset,
    destination,
  }));
  return toPage(forwards, places, limit);
}

/** Each of them once, although one with live and test payments is in two groups. */
function newestTransactions(filter: ForwardFilter, after: ForwardPlace | undefined): string {
  const onGroup = conditionsFor(filter, {
    network: `split_part(g.asset, '/', 1) = :network`,
    assets: 'g.asset = ANY(:assets)',
  });
  const onRow = [
    ...conditionsFor(filter, { from: 'r.block_time >= :from', before: 'r.block_time < :before' }),
    ...(after === undefined ? [] : [CAN_BE_AFTER]),
  ];
  const newestInAsset = `
    SELECT DISTINCT r.asset, r.block_time, r.tx_hash ${rowsOfGroup(SWEEPS, onRow)}
    ORDER BY r.block_time DESC, r.tx_hash DESC LIMIT :transactions`;
  return `
    ${startOfEachGroup(SWEEPS, onGroup, newestInAsset)}
    GROUP BY page.asset, page.block_time, page.tx_hash
    ORDER BY page.block_time DESC, page.tx_hash DESC, page.asset DESC LIMIT :transactions`;
}

function toForwards(rows: readonly ForwardedRow[]): OwnerForward[] {
  const forwards = new Map<string, OwnerForward>();
  for (const { time, txHash, asset, destination, blockTime, sweptBy, ...payment } of rows) {
    const key = [txHash, asset, destination].join();
    const forward = forwards.get(key) ?? {
      time,
      txHash,
      asset,
      destination,
      blockTime,
      sweptBy,
      payments: [],
    };
    forward.payments.push(payment);
    forwards.set(key, forward);
  }
  return [...forwards.values()];
}
