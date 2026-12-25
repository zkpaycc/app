import type { EntityManager } from 'typeorm';
import { ForwardEntity } from '../entities/index.js';
import { SWEPT_TO } from '../forwards.js';
import {
  conditionsFor,
  isAfter,
  newestOfEachGroup,
  readPage,
  type OwnerList,
  type Page,
  type PageRequest,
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

export interface ForwardWithPayments {
  readonly forward: ForwardEntity;
  readonly payments: readonly ForwardedPayment[];
}

const FORWARDS: OwnerList<ForwardEntity> = {
  entity: ForwardEntity,
  table: 'forwards',
  groups: ['asset'],
  time: 'block_time',
  key: 'id',
  keyType: 'uuid',
};

export async function listOwnerForwards(
  manager: EntityManager,
  scope: OwnerScope,
  filter: ForwardFilter,
  page: PageRequest,
): Promise<Page<ForwardWithPayments>> {
  const candidates = newestOfEachGroup(
    FORWARDS,
    conditionsFor(filter, {
      network: `split_part(g.asset, '/', 1) = :network`,
      assets: 'g.asset = ANY(:assets)',
    }),
    [
      ...conditionsFor(filter, {
        from: 'r.block_time >= :from',
        before: 'r.block_time < :before',
      }),
      ...isAfter(FORWARDS, page),
    ],
  );
  const { rows, next } = await readPage(manager, FORWARDS, scope, page, {
    livemode: filter.livemode,
    candidates,
    parameters: filter,
  });
  const payments = await listForwardedPayments(manager, rows);
  return {
    rows: rows.map((forward) => ({ forward, payments: payments.get(forward.id) ?? [] })),
    next,
  };
}

async function listForwardedPayments(
  manager: EntityManager,
  forwards: readonly ForwardEntity[],
): Promise<ReadonlyMap<string, readonly ForwardedPayment[]>> {
  if (forwards.length === 0) return new Map();
  const rows = await manager.query<(ForwardedPayment & { readonly forwardId: string })[]>(
    `SELECT f.id AS "forwardId", p.id_bytes AS "idBytes", p.digest, p.ref,
            p.reference_id AS "referenceId",
            sum(t.amount)::text AS "netAmount", sum(t.fee_amount)::text AS "feeAmount"
     FROM forwards f
     JOIN transfers t ON t.network = split_part(f.asset, '/', 1) AND t.tx_hash = f.tx_hash
       AND t.direction = 'sweep' AND t.status = 'confirmed' AND t.match = 'swept'
       AND t.asset = f.asset
     JOIN payments p ON p.digest = t.digest
       AND p.merchant_id = f.merchant_id AND ${SWEPT_TO} = f.destination
     WHERE f.id = ANY($1::uuid[])
     GROUP BY f.id, p.digest
     ORDER BY f.id, p.digest`,
    [forwards.map(({ id }) => id)],
  );
  return Map.groupBy(rows, ({ forwardId }) => forwardId);
}
