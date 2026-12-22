import { canonicalizeAssetFilter, formatUtcSeconds } from '@app/domain';
import { decodeId, digestHex as computeDigestHex, encodeId, parsePaymentRef } from '@zkpay/core';
import type { EntityManager } from 'typeorm';
import {
  ApiKeyEntity,
  DestinationEntity,
  EventEntity,
  MerchantActionEntity,
  MerchantWalletEntity,
  OrderEntity,
  PaymentEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
} from '../entities/index.js';

declare const OWNER_SCOPE_BRAND: unique symbol;

export type OwnerRole = 'owner' | 'staff';
export type OwnerVia = 'session' | 'api_key';

/**
 * Branded capability object proving the caller has been authenticated as a merchant (`AUTH-03`).
 * Only `createOwnerScope` (called by the auth guard or test harness) can construct one.
 * Every owner-scoped query in `libs/db/src/owner/` starts with `merchant_id = :mid` and
 * enforces strict live/test isolation for API keys (`D-175`).
 */
export interface OwnerScope {
  readonly [OWNER_SCOPE_BRAND]: true;
  readonly merchantId: string;
  readonly role: OwnerRole | null;
  readonly via: OwnerVia;
  readonly testMode: boolean | null;
}

export function createOwnerScope(input: {
  readonly merchantId: string;
  readonly role: OwnerRole | null;
  readonly via: OwnerVia;
  readonly testMode?: boolean | null;
}): OwnerScope {
  if (input.merchantId.length === 0) {
    throw new RangeError('OwnerScope requires a non-empty merchantId');
  }
  const testMode =
    input.via === 'api_key' ? Boolean(input.testMode) : (input.testMode ?? null);
  return {
    merchantId: input.merchantId,
    role: input.role,
    via: input.via,
    testMode,
  } as OwnerScope;
}

function effectiveLivemodeFilter(
  scope: OwnerScope,
  requestedLivemode?: boolean,
): boolean | undefined {
  if (scope.via === 'api_key') {
    return scope.testMode !== true;
  }
  return requestedLivemode;
}

export interface KeysetCursor {
  readonly createdAt: string;
  readonly id: string;
}

export function encodeCursor(cursor: KeysetCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

export function decodeCursor(raw: string): KeysetCursor | null {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      'createdAt' in parsed &&
      'id' in parsed &&
      typeof (parsed as { createdAt: unknown }).createdAt === 'string' &&
      typeof (parsed as { id: unknown }).id === 'string'
    ) {
      const createdAt = (parsed as { createdAt: string }).createdAt;
      const id = (parsed as { id: string }).id;
      if (Number.isNaN(Date.parse(createdAt)) || id.length === 0) return null;
      return { createdAt, id };
    }
    return null;
  } catch {
    return null;
  }
}

export interface ListOwnerPaymentsFilter {
  readonly status?: string;
  readonly network?: string;
  readonly asset?: string;
  readonly kind?: string;
  readonly livemode?: boolean;
  readonly merchantReference?: string;
  readonly hasExceptions?: boolean;
  readonly query?: string;
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
  readonly cursor?: string;
}

export async function listOwnerPayments(
  manager: EntityManager,
  scope: OwnerScope,
  filter: ListOwnerPaymentsFilter = {},
): Promise<{ readonly data: PaymentEntity[]; readonly nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
  const qb = manager
    .getRepository(PaymentEntity)
    .createQueryBuilder('p')
    .where('p.merchant_id = :mid', { mid: scope.merchantId });

  const livemode = effectiveLivemodeFilter(scope, filter.livemode);
  if (livemode !== undefined) {
    qb.andWhere('p.livemode = :livemode', { livemode });
  }
  if (filter.status !== undefined) {
    qb.andWhere('p.status = :status', { status: filter.status });
  }
  if (filter.network !== undefined) {
    qb.andWhere('p.network = :network', { network: filter.network });
  }
  if (filter.asset !== undefined) {
    qb.andWhere('p.asset = :asset', { asset: canonicalizeAssetFilter(filter.asset) });
  }
  if (filter.kind !== undefined) {
    qb.andWhere('p.kind = :kind', { kind: filter.kind });
  }
  if (filter.merchantReference !== undefined) {
    qb.andWhere('p.merchant_reference = :mref', { mref: filter.merchantReference });
  }
  if (filter.hasExceptions === true) {
    qb.andWhere('cardinality(p.exceptions) > 0');
  }
  if (filter.from !== undefined) {
    qb.andWhere('p.created_at >= :from', { from: filter.from.toISOString() });
  }
  if (filter.to !== undefined) {
    qb.andWhere('p.created_at <= :to', { to: filter.to.toISOString() });
  }
  if (filter.query !== undefined && filter.query.trim().length > 0) {
    const q = filter.query.trim();
    let cleanRef = q.replace(/[\s-]+/g, '').toUpperCase();
    try {
      cleanRef = parsePaymentRef(q).replace(/-/g, '');
    } catch {
      // Not a Crockford payment ref
    }
    let qHex = q.replace(/^0x/i, '').toLowerCase();
    if (/^zkpay1/i.test(q)) {
      try {
        qHex = computeDigestHex(decodeId(q).payload);
      } catch {
        // Invalid zkpay1 text
      }
    }
    const escapedLike = q.replace(/[\\%_]/g, (m) => `\\${m}`);
    qb.andWhere(
      `(p.ref = :qRef OR p.merchant_reference ILIKE :qLike ESCAPE '\\' OR p.deposit_address ILIKE :qLike ESCAPE '\\' OR encode(p.digest, 'hex') = :qHex)`,
      {
        qRef: cleanRef,
        qLike: `%${escapedLike}%`,
        qHex,
      },
    );
  }
  if (filter.cursor !== undefined) {
    const c = decodeCursor(filter.cursor);
    if (c !== null) {
      qb.andWhere(
        `(p.created_at < :cTime OR (p.created_at = :cTime AND p.digest < decode(:cHex, 'hex')))`,
        { cTime: c.createdAt, cHex: c.id },
      );
    }
  }

  const rows = await qb
    .orderBy('p.created_at', 'DESC')
    .addOrderBy('p.digest', 'DESC')
    .limit(limit + 1)
    .getMany();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.digest.toString('hex') })
      : null;

  return { data: page, nextCursor };
}

export async function getOwnerPaymentByDigest(
  manager: EntityManager,
  scope: OwnerScope,
  digest: Buffer,
): Promise<PaymentEntity | null> {
  const qb = manager
    .getRepository(PaymentEntity)
    .createQueryBuilder('p')
    .where('p.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('p.digest = :digest', { digest });

  const livemode = effectiveLivemodeFilter(scope);
  if (livemode !== undefined) {
    qb.andWhere('p.livemode = :livemode', { livemode });
  }

  return qb.getOne();
}

export interface ForwardLedgerItem {
  readonly network: string;
  readonly tx_hash: string;
  readonly asset: string;
  readonly destination: string;
  readonly swept_by: string | null;
  readonly block_time: string;
  readonly gross_amount: string;
  readonly fee_amount: string;
  readonly net_amount: string;
  readonly payments: readonly {
    readonly id: string;
    readonly digest: string;
    readonly ref: string;
    readonly merchant_reference: string | null;
    readonly merchant_amount: string;
    readonly fee_amount: string;
  }[];
}

export interface ListOwnerForwardsFilter {
  readonly network?: string;
  readonly asset?: string;
  readonly livemode?: boolean;
  readonly from?: Date;
  readonly to?: Date;
  readonly limit?: number;
  readonly cursor?: string;
}

/**
 * Owner-scoped Forwards (Payouts) reconciliation ledger (`API-06`, `D-172`) grouped by
 * `(network, tx_hash, asset)` over confirmed sweep rows in unified `transfers`, with batched
 * constituent-payment hydration (2 SQL queries total, zero N+1).
 */
export async function listOwnerForwards(
  manager: EntityManager,
  scope: OwnerScope,
  filter: ListOwnerForwardsFilter = {},
): Promise<{ readonly data: ForwardLedgerItem[]; readonly nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 25, 1), 100);
  const params: unknown[] = [scope.merchantId];
  const conditions: string[] = [
    'p.merchant_id = $1',
    `t.direction = 'sweep'`,
    `t.status = 'confirmed'`,
    `t.match = 'swept'`,
  ];

  const livemode = effectiveLivemodeFilter(scope, filter.livemode);
  if (livemode !== undefined) {
    params.push(livemode);
    conditions.push(`p.livemode = $${String(params.length)}`);
  }
  if (filter.network !== undefined) {
    params.push(filter.network);
    conditions.push(`t.network = $${String(params.length)}`);
  }
  if (filter.asset !== undefined) {
    params.push(canonicalizeAssetFilter(filter.asset));
    conditions.push(`t.asset = $${String(params.length)}`);
  }
  if (filter.from !== undefined) {
    params.push(filter.from.toISOString());
    conditions.push(`t.block_time >= $${String(params.length)}`);
  }
  if (filter.to !== undefined) {
    params.push(filter.to.toISOString());
    conditions.push(`t.block_time <= $${String(params.length)}`);
  }
  if (filter.cursor !== undefined) {
    const c = decodeCursor(filter.cursor);
    if (c !== null) {
      params.push(c.createdAt, c.id);
      const tIdx = String(params.length - 1);
      const idIdx = String(params.length);
      conditions.push(`(t.block_time < $${tIdx} OR (t.block_time = $${tIdx} AND t.tx_hash < $${idIdx}))`);
    }
  }

  params.push(limit + 1);
  const limitIdx = String(params.length);

  interface GroupRow {
    network: string;
    tx_hash: string;
    asset: string;
    destination: string;
    swept_by: string | null;
    block_time: Date | string;
    net_amount: string;
    fee_amount: string;
    gross_amount: string;
  }

  const groupRows: GroupRow[] = await manager.query(
    `
    SELECT
      t.network,
      t.tx_hash,
      t.asset,
      MIN(p.destination_caip10) AS destination,
      MAX(t.from_address) AS swept_by,
      MAX(t.block_time) AS block_time,
      SUM(t.amount)::text AS net_amount,
      SUM(t.fee_amount)::text AS fee_amount,
      SUM(t.amount + t.fee_amount)::text AS gross_amount
    FROM transfers t
    INNER JOIN payments p ON p.digest = t.digest
    WHERE ${conditions.join(' AND ')}
    GROUP BY t.network, t.tx_hash, t.asset
    ORDER BY MAX(t.block_time) DESC, t.tx_hash DESC
    LIMIT $${limitIdx}
    `,
    params,
  );

  const hasMore = groupRows.length > limit;
  const pageGroups = hasMore ? groupRows.slice(0, limit) : groupRows;

  const membersByKey = new Map<
    string,
    Array<{
      readonly id: string;
      readonly digest: string;
      readonly ref: string;
      readonly merchant_reference: string | null;
      readonly merchant_amount: string;
      readonly fee_amount: string;
    }>
  >();

  if (pageGroups.length > 0) {
    const txHashes = [...new Set(pageGroups.map((g) => g.tx_hash))];
    interface MemberRow {
      network: string;
      tx_hash: string;
      asset: string;
      id_bytes: Buffer;
      digest_hex: string;
      ref: string;
      merchant_reference: string | null;
      merchant_amount: string;
      fee_amount: string;
    }
    const members: MemberRow[] = await manager.query(
      `
      SELECT
        t.network,
        t.tx_hash,
        t.asset,
        p.id_bytes,
        encode(p.digest, 'hex') AS digest_hex,
        p.ref,
        p.merchant_reference,
        t.amount::text AS merchant_amount,
        t.fee_amount::text AS fee_amount
      FROM transfers t
      INNER JOIN payments p ON p.digest = t.digest
      WHERE p.merchant_id = $1
        AND t.direction = 'sweep'
        AND t.status = 'confirmed'
        AND t.match = 'swept'
        AND t.tx_hash = ANY($2::text[])
      ORDER BY p.digest ASC
      `,
      [scope.merchantId, txHashes],
    );
    for (const m of members) {
      const k = `${m.network}\0${m.tx_hash}\0${m.asset}`;
      const list = membersByKey.get(k) ?? [];
      list.push({
        id: encodeId(m.id_bytes),
        digest: m.digest_hex,
        ref: `${m.ref.slice(0, 5)}-${m.ref.slice(5, 10)}`,
        merchant_reference: m.merchant_reference,
        merchant_amount: m.merchant_amount,
        fee_amount: m.fee_amount,
      });
      membersByKey.set(k, list);
    }
  }

  const items: ForwardLedgerItem[] = pageGroups.map((g) => ({
    network: g.network,
    tx_hash: g.tx_hash,
    asset: g.asset,
    destination: g.destination,
    swept_by: g.swept_by,
    block_time: formatUtcSeconds(g.block_time),
    gross_amount: g.gross_amount,
    fee_amount: g.fee_amount,
    net_amount: g.net_amount,
    payments: membersByKey.get(`${g.network}\0${g.tx_hash}\0${g.asset}`) ?? [],
  }));

  const last = items[items.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ createdAt: last.block_time, id: last.tx_hash })
      : null;

  return { data: items, nextCursor };
}

export async function listOwnerOrders(
  manager: EntityManager,
  scope: OwnerScope,
  options: { readonly limit?: number; readonly cursor?: string } = {},
): Promise<{ readonly data: OrderEntity[]; readonly nextCursor: string | null }> {
  const limit = Math.min(Math.max(options.limit ?? 25, 1), 100);
  const qb = manager
    .getRepository(OrderEntity)
    .createQueryBuilder('o')
    .where('o.merchant_id = :mid', { mid: scope.merchantId });

  const livemode = effectiveLivemodeFilter(scope);
  if (livemode !== undefined) {
    qb.andWhere(
      `EXISTS (SELECT 1 FROM payments p WHERE p.order_handle = o.handle AND p.livemode = :livemode)`,
      { livemode },
    );
  }
  if (options.cursor !== undefined) {
    const c = decodeCursor(options.cursor);
    if (c !== null) {
      qb.andWhere('(o.created_at < :cTime OR (o.created_at = :cTime AND o.handle < :cId))', {
        cTime: c.createdAt,
        cId: c.id,
      });
    }
  }

  const rows = await qb
    .orderBy('o.created_at', 'DESC')
    .addOrderBy('o.handle', 'DESC')
    .limit(limit + 1)
    .getMany();

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.handle })
      : null;
  return { data: page, nextCursor };
}

export async function getOwnerOrder(
  manager: EntityManager,
  scope: OwnerScope,
  handle: string,
): Promise<{ readonly order: OrderEntity; readonly digests: Buffer[] } | null> {
  const order = await manager
    .getRepository(OrderEntity)
    .createQueryBuilder('o')
    .where('o.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('o.handle = :handle', { handle })
    .getOne();
  if (order === null) return null;

  const members = await manager
    .getRepository(PaymentEntity)
    .createQueryBuilder('p')
    .where('p.order_handle = :handle', { handle })
    .orderBy('p.order_position', 'ASC')
    .getMany();

  return { order, digests: members.map((p) => p.digest) };
}

export async function listOwnerEndpoints(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<WebhookEndpointEntity[]> {
  return manager
    .getRepository(WebhookEndpointEntity)
    .createQueryBuilder('e')
    .where('e.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('e.deleted_at IS NULL')
    .orderBy('e.created_at', 'DESC')
    .getMany();
}

export async function getOwnerEndpoint(
  manager: EntityManager,
  scope: OwnerScope,
  endpointId: string,
): Promise<WebhookEndpointEntity | null> {
  return manager
    .getRepository(WebhookEndpointEntity)
    .createQueryBuilder('e')
    .where('e.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('e.id = :id', { id: endpointId })
    .andWhere('e.deleted_at IS NULL')
    .getOne();
}

export interface ListOwnerEventsFilter {
  readonly paymentDigest?: Buffer;
  readonly endpointId?: string;
  readonly type?: string;
  readonly limit?: number;
  readonly cursor?: string;
}

export async function listOwnerEvents(
  manager: EntityManager,
  scope: OwnerScope,
  filter: ListOwnerEventsFilter = {},
): Promise<{ readonly data: EventEntity[]; readonly nextCursor: string | null }> {
  const limit = Math.min(Math.max(filter.limit ?? 50, 1), 100);
  const qb = manager
    .getRepository(EventEntity)
    .createQueryBuilder('ev')
    .where('ev.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere(`ev.type <> 'payment.state_changed'`);

  const livemode = effectiveLivemodeFilter(scope);
  if (livemode !== undefined) {
    qb.andWhere(
      `(ev.digest IS NULL OR EXISTS (SELECT 1 FROM payments p WHERE p.digest = ev.digest AND p.livemode = :livemode))`,
      { livemode },
    );
  }
  if (filter.paymentDigest !== undefined) {
    qb.andWhere('ev.digest = :digest', { digest: filter.paymentDigest });
  }
  if (filter.endpointId !== undefined) {
    qb.andWhere(
      'EXISTS (SELECT 1 FROM webhook_deliveries wd WHERE wd.event_seq = ev.seq AND wd.endpoint_id = :eid)',
      { eid: filter.endpointId },
    );
  }
  if (filter.type !== undefined) {
    qb.andWhere('ev.type = :type', { type: filter.type });
  }
  if (filter.cursor !== undefined) {
    const c = decodeCursor(filter.cursor);
    if (c !== null) {
      qb.andWhere('ev.seq < :cSeq', { cSeq: c.id });
    }
  }

  const rows = await qb.orderBy('ev.seq', 'DESC').limit(limit + 1).getMany();
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last !== undefined
      ? encodeCursor({ createdAt: last.createdAt.toISOString(), id: last.seq })
      : null;

  return { data: page, nextCursor };
}

export interface EventEndpointDeliverySummary {
  readonly endpointId: string;
  readonly status: string;
  readonly attemptsCount: number;
  readonly lastStatusCode: number | null;
  readonly lastError: string | null;
  readonly attempts: readonly WebhookDeliveryEntity[];
}

export async function getOwnerEvent(
  manager: EntityManager,
  scope: OwnerScope,
  eventId: string,
): Promise<{
  readonly event: EventEntity;
  readonly deliveries: EventEndpointDeliverySummary[];
} | null> {
  const qb = manager
    .getRepository(EventEntity)
    .createQueryBuilder('ev')
    .where('ev.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('ev.id = :id', { id: eventId });

  const livemode = effectiveLivemodeFilter(scope);
  if (livemode !== undefined) {
    qb.andWhere(
      `(ev.digest IS NULL OR EXISTS (SELECT 1 FROM payments p WHERE p.digest = ev.digest AND p.livemode = :livemode))`,
      { livemode },
    );
  }

  const event = await qb.getOne();
  if (event === null) return null;

  const attemptRows = await manager
    .getRepository(WebhookDeliveryEntity)
    .createQueryBuilder('wd')
    .innerJoin(WebhookEndpointEntity, 'ep', 'ep.id = wd.endpoint_id AND ep.merchant_id = :mid', {
      mid: scope.merchantId,
    })
    .where('wd.event_seq = :seq', { seq: event.seq })
    .orderBy('wd.endpoint_id', 'ASC')
    .addOrderBy('wd.attempt', 'ASC')
    .getMany();

  const grouped = new Map<string, WebhookDeliveryEntity[]>();
  for (const row of attemptRows) {
    const list = grouped.get(row.endpointId) ?? [];
    list.push(row);
    grouped.set(row.endpointId, list);
  }

  const deliveries: EventEndpointDeliverySummary[] = [...grouped.entries()].map(
    ([endpointId, attempts]) => {
      const latest = attempts[attempts.length - 1];
      return {
        endpointId,
        status: latest?.status ?? 'pending',
        attemptsCount: attempts.length,
        lastStatusCode: latest?.statusCode ?? null,
        lastError: latest?.error ?? null,
        attempts,
      };
    },
  );

  return { event, deliveries };
}

export async function listOwnerDestinations(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<DestinationEntity[]> {
  return manager
    .getRepository(DestinationEntity)
    .createQueryBuilder('d')
    .where('d.merchant_id = :mid', { mid: scope.merchantId })
    .orderBy('d.created_at', 'DESC')
    .getMany();
}

export async function getOwnerDestination(
  manager: EntityManager,
  scope: OwnerScope,
  destinationId: string,
): Promise<DestinationEntity | null> {
  return manager
    .getRepository(DestinationEntity)
    .createQueryBuilder('d')
    .where('d.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('d.id = :id', { id: destinationId })
    .getOne();
}

export async function listOwnerDestinationChanges(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<MerchantActionEntity[]> {
  return manager
    .getRepository(MerchantActionEntity)
    .createQueryBuilder('ma')
    .where('ma.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere(`ma.action LIKE 'destination.%'`)
    .orderBy('ma.created_at', 'DESC')
    .getMany();
}

export async function listOwnerApiKeys(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<ApiKeyEntity[]> {
  return manager
    .getRepository(ApiKeyEntity)
    .createQueryBuilder('k')
    .where('k.merchant_id = :mid', { mid: scope.merchantId })
    .orderBy('k.created_at', 'DESC')
    .getMany();
}

export async function getOwnerApiKey(
  manager: EntityManager,
  scope: OwnerScope,
  keyId: string,
): Promise<ApiKeyEntity | null> {
  return manager
    .getRepository(ApiKeyEntity)
    .createQueryBuilder('k')
    .where('k.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('k.id = :id', { id: keyId })
    .getOne();
}

export async function listOwnerWallets(
  manager: EntityManager,
  scope: OwnerScope,
): Promise<MerchantWalletEntity[]> {
  return manager
    .getRepository(MerchantWalletEntity)
    .createQueryBuilder('w')
    .where('w.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('w.removed_at IS NULL')
    .orderBy('w.added_at', 'ASC')
    .getMany();
}

export async function getOwnerWallet(
  manager: EntityManager,
  scope: OwnerScope,
  walletId: string,
): Promise<MerchantWalletEntity | null> {
  return manager
    .getRepository(MerchantWalletEntity)
    .createQueryBuilder('w')
    .where('w.merchant_id = :mid', { mid: scope.merchantId })
    .andWhere('w.id = :id', { id: walletId })
    .andWhere('w.removed_at IS NULL')
    .getOne();
}
