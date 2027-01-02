import { formatAccountCaip10Display, formatUtcSeconds, generateEventId } from '@app/domain';
import type { EntityManager } from 'typeorm';
import {
  DestinationEntity,
  EventEntity,
  MerchantActionEntity,
  PaymentEntity,
  type DestinationChange,
} from '../entities/index.js';
import { unwrapReturningRows } from '../query-utils.js';
import { wakeRelay } from '../webhook-deliveries.js';
import { insertMerchantAction, type SignedAction } from './actions.js';
import {
  PLACE_TIME,
  toPage,
  toPlaceTime,
  type Page,
  type PageRequest,
  type Place,
} from './pages.js';
import type { OwnerScope } from './scope.js';

export interface ListedDestination {
  readonly id: string;
  readonly network: string;
  readonly livemode: boolean;
  readonly caip10: string;
  readonly status: string;
  readonly ownerSignature: string;
  readonly signedText: string;
  readonly signedBy: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface DestinationFilters {
  readonly status?: string | undefined;
  readonly livemode?: boolean | undefined;
  readonly network?: string | undefined;
}

export interface SignedWallet {
  readonly network: string;
  readonly livemode: boolean;
  readonly destination: Buffer;
  readonly caip10: string;
  readonly activatedActionId: string;
}

export async function listOwnerDestinations(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  filters: DestinationFilters = {},
): Promise<ListedDestination[]> {
  return manager.query<ListedDestination[]>(
    `SELECT d.id, d.network, d.livemode, d.caip10, d.status,
            a.signature AS "ownerSignature",
            a.signed_text AS "signedText", a.account AS "signedBy",
            d.created_at AS "createdAt", d.updated_at AS "updatedAt"
     FROM destinations d
     JOIN merchant_actions a ON a.id = d.activated_action_id
     WHERE d.merchant_id = $1
       AND ($2::text IS NULL OR d.status = $2)
       AND ($3::boolean IS NULL OR d.livemode = $3)
       AND ($4::text IS NULL OR d.network = $4)
     ORDER BY d.created_at DESC, d.id DESC`,
    [merchantId, filters.status ?? null, filters.livemode ?? null, filters.network ?? null],
  );
}

export async function getOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
): Promise<DestinationEntity | null> {
  return manager.findOneBy(DestinationEntity, { merchantId, id });
}

export async function findOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  { network, destination }: Pick<SignedWallet, 'network' | 'destination'>,
): Promise<DestinationEntity | null> {
  return manager.findOneBy(DestinationEntity, { merchantId, network, destination });
}

export async function findActiveOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  network: string,
): Promise<DestinationEntity | null> {
  return manager.findOneBy(DestinationEntity, { merchantId, network, status: 'active' });
}

export async function findActiveWallet(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  network: string,
): Promise<Buffer | null> {
  const active = await manager.findOne(DestinationEntity, {
    select: { id: true, destination: true },
    where: { merchantId, network, status: 'active' },
  });
  return active?.destination ?? null;
}

const CHANGE_IS_AFTER = `(a.created_at, a.id) < (${PLACE_TIME}, :placeKey::uuid)`;

export async function listOwnerDestinationChanges(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  livemode?: boolean,
  page?: PageRequest,
): Promise<Page<MerchantActionEntity & { readonly change: DestinationChange }>> {
  const qb = manager
    .createQueryBuilder(MerchantActionEntity, 'a')
    .addSelect(toPlaceTime('a.created_at'), 'time')
    .addSelect('a.id::text', 'key')
    .where('a.merchant_id = :merchantId AND a.change IS NOT NULL', { merchantId });
  if (livemode !== undefined) {
    qb.andWhere("(a.change->>'livemode')::boolean = :livemode", { livemode });
  }
  if (page?.after !== undefined) {
    qb.andWhere(CHANGE_IS_AFTER, { placeTime: page.after.time, placeKey: page.after.key });
  }
  qb.orderBy('a.created_at', 'DESC').addOrderBy('a.id', 'DESC');
  if (page !== undefined) qb.limit(page.limit + 1);
  const { entities, raw } = await qb.getRawAndEntities<Place>();
  const rows = entities as (MerchantActionEntity & { readonly change: DestinationChange })[];
  if (page === undefined) return { rows, next: null };
  return toPage(rows, raw.map(({ time, key }) => ({ time, key })), page.limit);
}

export async function activateOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  { network, livemode, destination, caip10, activatedActionId }: SignedWallet,
): Promise<{ readonly id: string; readonly createdAt: Date } | null> {
  const [row] = await manager.query<{ id: string; createdAt: Date }[]>(
    `INSERT INTO destinations (merchant_id, network, livemode, destination, caip10, status, activated_action_id)
     VALUES ($1, $2, $3, $4, $5, 'active', $6)
     ON CONFLICT (merchant_id, network, destination) DO UPDATE
       SET status = 'active', caip10 = excluded.caip10, updated_at = now(),
           activated_action_id = excluded.activated_action_id
       WHERE destinations.status <> 'active'
     RETURNING id, created_at AS "createdAt"`,
    [merchantId, network, livemode, destination, caip10, activatedActionId],
  );
  return row ?? null;
}

export async function replaceOwnerDestination(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<{ readonly updatedAt: Date } | null> {
  return stopUsing(manager, scope, id, { from: ['active'], to: 'replaced' });
}

export async function retireOwnerDestination(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<{ readonly updatedAt: Date } | null> {
  return stopUsing(manager, scope, id, { from: ['active', 'replaced'], to: 'retired' });
}

async function stopUsing(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  id: string,
  { from, to }: { readonly from: readonly string[]; readonly to: string },
): Promise<{ readonly updatedAt: Date } | null> {
  const [row] = unwrapReturningRows<{ updatedAt: Date }>(
    await manager.query(
      `UPDATE destinations SET status = $3, updated_at = now()
       WHERE merchant_id = $1 AND id = $2 AND status = ANY($4)
       RETURNING updated_at AS "updatedAt"`,
      [merchantId, id, to, from],
    ),
  );
  return row ?? null;
}

export async function recordDestinationChange(
  manager: EntityManager,
  signed: SignedAction,
  change: DestinationChange,
): Promise<MerchantActionEntity> {
  const action = await insertMerchantAction(manager, signed, change);
  await manager.insert(EventEntity, {
    id: generateEventId(),
    type: 'destination.changed',
    merchantId: signed.merchantId,
    livemode: change.livemode,
    dedupeKey: `destination.changed:${action.id}`,
    data: {
      merchant_id: signed.merchantId,
      change: {
        id: action.id,
        ...change,
        signed_by: formatAccountCaip10Display(signed.account),
        applied_at: formatUtcSeconds(action.createdAt),
      },
    },
  });
  await wakeRelay(manager);
  return action;
}

export interface ChannelPayments {
  readonly total: number;
  readonly newest: readonly PaymentEntity[];
}

export async function listChannelPaymentsTo(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  { network, destination }: Pick<SignedWallet, 'network' | 'destination'>,
  limit: number,
): Promise<ChannelPayments> {
  const [newest, total] = await manager
    .createQueryBuilder(PaymentEntity, 'p')
    .where('p.merchant_id = :merchantId AND p.network = :network', { merchantId, network })
    .andWhere("p.destination = :destination AND p.kind = 'per_customer'", { destination })
    .orderBy('p.created_at', 'DESC')
    .limit(limit)
    .getManyAndCount();
  return { total, newest };
}
