import { INTERNAL_STATE_CHANGED_EVENT, KNOWN_EVENT_TYPES } from '@app/domain';
import { In, type EntityManager } from 'typeorm';
import {
  EventEntity,
  PaymentEntity,
  type DeliveryAttempt,
  type WebhookDeliveryEntity,
} from '../entities/index.js';
import { openDeliveries, receiverOf, wakeRelay, type DeliveryKey } from '../webhook-deliveries.js';
import { readableModes, toPage, type Page, type PageRequest } from './pages.js';
import type { OwnerScope } from './scope.js';

const HIGHEST_SEQ = '9223372036854775807';

export interface OwnerDelivery extends DeliveryKey {
  readonly envelopeVersion: number;
  readonly status: WebhookDeliveryEntity['status'];
  readonly attempts: number;
  readonly attemptLog: readonly DeliveryAttempt[];
}

export interface OwnerEvent {
  readonly event: EventEntity;
  readonly paymentIdBytes: Buffer | null;
  readonly deliveries: readonly OwnerDelivery[];
}

export interface EventFilter {
  readonly livemode?: boolean | undefined;
  readonly paymentDigest?: Buffer | undefined;
  readonly endpointId?: string | undefined;
  readonly type?: string | undefined;
}

export interface ResendTarget {
  readonly endpointId: string;
  readonly receiver: string;
  readonly isActive: boolean;
  readonly wasSent: boolean;
  readonly isInProgress: boolean;
  readonly isPaymentOverride: boolean;
}

const WHOLE_LOG = 'd.attempt_log';
const END_OF_LOG = `jsonb_path_query_array(d.attempt_log, '$[last]')`;

export async function listOwnerEvents(
  manager: EntityManager,
  scope: OwnerScope,
  filter: EventFilter,
  { limit, after }: PageRequest<EventEntity>,
): Promise<Page<OwnerEvent, EventEntity>> {
  const { livemode, type, ...asked } = filter;
  const found = await manager
    .createQueryBuilder(EventEntity, 'ev')
    .where(
      `ev.merchant_id = :merchantId AND ev.seq IN (
         SELECT seq FROM (${newestEvents(filter)}) AS newest ORDER BY seq DESC LIMIT :rows
       )`,
      {
        ...asked,
        merchantId: scope.merchantId,
        modes: readableModes(scope, livemode),
        types: type === undefined ? KNOWN_EVENT_TYPES : [type],
        before: after?.seq ?? HIGHEST_SEQ,
        rows: limit + 1,
      },
    )
    .orderBy('ev.seq', 'DESC')
    .getMany();
  const { rows, next } = toPage(found, found, limit);
  return { rows: await addDeliveries(manager, scope, rows, END_OF_LOG), next };
}

export async function findOwnerEvent(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<EventEntity | null> {
  return manager.findOneBy(EventEntity, {
    id,
    merchantId: scope.merchantId,
    livemode: In(readableModes(scope)),
    type: In(KNOWN_EVENT_TYPES),
  });
}

export async function getOwnerEvent(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<OwnerEvent | null> {
  const event = await findOwnerEvent(manager, scope, id);
  const [found] = await addDeliveries(manager, scope, event === null ? [] : [event], WHOLE_LOG);
  return found ?? null;
}

export async function listResendTargets(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  eventSeq: string,
): Promise<ResendTarget[]> {
  const rows = await manager.query<
    {
      readonly endpointId: string;
      readonly merchantId: string | null;
      readonly url: string;
      readonly isActive: boolean;
      readonly wasSent: boolean;
      readonly isInProgress: boolean;
    }[]
  >(
    `SELECT e.id AS "endpointId",
            e.merchant_id AS "merchantId",
            e.url,
            e.deleted_at IS NULL AS "isActive",
            d.event_seq IS NOT NULL AS "wasSent",
            d.next_attempt_at IS NOT NULL AS "isInProgress"
     FROM webhook_endpoints e
     LEFT JOIN webhook_deliveries d ON d.endpoint_id = e.id AND d.event_seq = $2
     WHERE (
       e.merchant_id = $1 AND (e.deleted_at IS NULL OR d.event_seq IS NOT NULL)
     ) OR (
       e.payment_digest = (SELECT digest FROM events WHERE seq = $2 AND merchant_id = $1)
       AND (e.deleted_at IS NULL OR d.event_seq IS NOT NULL)
     )
     ORDER BY e.created_at, e.id
     FOR SHARE OF e`,
    [merchantId, eventSeq],
  );
  return rows.map(({ endpointId, merchantId: owner, url, isActive, wasSent, isInProgress }) => ({
    endpointId,
    receiver: receiverOf({ id: endpointId, merchantId: owner, url }),
    isActive,
    wasSent,
    isInProgress,
    isPaymentOverride: owner === null,
  }));
}

export async function resendOwnerEvent(
  manager: EntityManager,
  eventSeq: string,
  targets: readonly Pick<ResendTarget, 'endpointId' | 'receiver'>[],
): Promise<DeliveryKey[]> {
  const opened = await openDeliveries(
    manager,
    targets.map(({ endpointId, receiver }) => ({ eventSeq, endpointId, receiver })),
  );
  await wakeRelay(manager);
  return opened;
}

function newestEvents({ paymentDigest, endpointId }: EventFilter): string {
  if (paymentDigest !== undefined) return newestOfEachType('digest = :paymentDigest');
  return endpointId === undefined
    ? newestOfEachType('merchant_id = :merchantId')
    : newestOfEachType('endpoint_id = :endpointId', 'webhook_deliveries', 'event_seq');
}

function newestOfEachType(isAsked: string, table = 'events', seq = 'seq'): string {
  const onlyPublic =
    table === 'events' ? ` AND type <> '${INTERNAL_STATE_CHANGED_EVENT}'` : '';
  return `
    SELECT page.seq
    FROM unnest(:modes::boolean[]) AS wanted_mode, unnest(:types::text[]) AS wanted_type,
    LATERAL (
      SELECT ${seq} AS seq FROM ${table}
      WHERE ${isAsked} AND livemode = wanted_mode AND type = wanted_type${onlyPublic} AND ${seq} < :before
      ORDER BY ${seq} DESC LIMIT :rows
    ) AS page`;
}

async function addDeliveries(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  events: readonly EventEntity[],
  log: typeof WHOLE_LOG | typeof END_OF_LOG,
): Promise<OwnerEvent[]> {
  if (events.length === 0) return [];
  const deliveries = await manager.query<OwnerDelivery[]>(
    `SELECT d.event_seq AS "eventSeq", d.endpoint_id AS "endpointId",
            e.envelope_version AS "envelopeVersion", d.status, d.attempts,
            ${log} AS "attemptLog"
     FROM webhook_deliveries d
     JOIN events ev ON ev.seq = d.event_seq
     JOIN webhook_endpoints e ON e.id = d.endpoint_id
       AND (e.merchant_id = $1 OR (e.payment_digest = ev.digest AND ev.merchant_id = $1))
     WHERE d.event_seq = ANY($2)
     ORDER BY e.created_at, e.id`,
    [merchantId, events.map(({ seq }) => seq)],
  );
  const payments = await manager.find(PaymentEntity, {
    select: { digest: true, idBytes: true },
    where: { digest: In(events.flatMap(({ digest }) => digest ?? [])) },
  });
  const paymentIds = new Map(payments.map((p) => [p.digest.toString('hex'), p.idBytes]));
  const byEvent = Map.groupBy(deliveries, ({ eventSeq }) => eventSeq);
  return events.map((event) => ({
    event,
    paymentIdBytes: paymentIds.get(event.digest?.toString('hex') ?? '') ?? null,
    deliveries: byEvent.get(event.seq) ?? [],
  }));
}
