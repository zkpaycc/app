import type { EntityManager } from 'typeorm';
import { EventEntity, WebhookDeliveryEntity, WebhookEndpointEntity } from '../entities/index.js';
import { effectiveLivemodeFilter, type OwnerScope } from './scope.js';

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
