import { formatUtcSeconds, generateEventId } from '@app/domain';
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
import type { OwnerScope } from './scope.js';

export interface ListedDestination {
  readonly id: string;
  readonly family: string;
  readonly caip10: string;
  readonly status: string;
  readonly ownerSignature: string;
  readonly signedText: string | null;
  readonly signedBy: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

export interface SignedWallet {
  readonly family: string;
  readonly destination: Buffer;
  readonly caip10: string;
  readonly ownerSignature: string;
}

export async function listOwnerDestinations(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  status?: string,
): Promise<ListedDestination[]> {
  return manager.query<ListedDestination[]>(
    `SELECT d.id, d.family, d.caip10, d.status, d.owner_signature AS "ownerSignature",
            signed.signed_text AS "signedText", signed.account AS "signedBy",
            d.created_at AS "createdAt", d.updated_at AS "updatedAt"
     FROM destinations d
     LEFT JOIN LATERAL (
       SELECT a.signed_text, a.account FROM merchant_actions a
       WHERE a.merchant_id = d.merchant_id AND a.signature = d.owner_signature
       LIMIT 1
     ) AS signed ON true
     WHERE d.merchant_id = $1 AND ($2::text IS NULL OR d.status = $2)
     ORDER BY d.created_at DESC, d.id DESC`,
    [merchantId, status ?? null],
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
  { family, destination }: Pick<SignedWallet, 'family' | 'destination'>,
): Promise<DestinationEntity | null> {
  return manager.findOneBy(DestinationEntity, { merchantId, family, destination });
}

export async function findActiveOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  family: string,
): Promise<DestinationEntity | null> {
  return manager.findOneBy(DestinationEntity, { merchantId, family, status: 'active' });
}

export async function findActiveWallet(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  family: string,
): Promise<Buffer | null> {
  const active = await manager.findOne(DestinationEntity, {
    select: { id: true, destination: true },
    where: { merchantId, family, status: 'active' },
  });
  return active?.destination ?? null;
}

export async function listOwnerDestinationChanges(
  manager: EntityManager,
  { merchantId }: OwnerScope,
): Promise<(MerchantActionEntity & { readonly change: DestinationChange })[]> {
  const actions = await manager
    .createQueryBuilder(MerchantActionEntity, 'a')
    .where('a.merchant_id = :merchantId AND a.change IS NOT NULL', { merchantId })
    .orderBy('a.created_at', 'DESC')
    .addOrderBy('a.id', 'DESC')
    .getMany();
  return actions as (MerchantActionEntity & { change: DestinationChange })[];
}

/** Lets new payments go to a wallet, whether it is new or was used before. `null` if they already may. */
export async function activateOwnerDestination(
  manager: EntityManager,
  { merchantId }: OwnerScope,
  { family, destination, caip10, ownerSignature }: SignedWallet,
): Promise<{ readonly id: string; readonly createdAt: Date } | null> {
  const [row] = await manager.query<{ id: string; createdAt: Date }[]>(
    `INSERT INTO destinations (merchant_id, family, destination, caip10, status, owner_signature)
     VALUES ($1, $2, $3, $4, 'active', $5)
     ON CONFLICT (merchant_id, family, destination) DO UPDATE
       SET status = 'active', caip10 = excluded.caip10, updated_at = now(),
           owner_signature = excluded.owner_signature
       WHERE destinations.status <> 'active'
     RETURNING id, created_at AS "createdAt"`,
    [merchantId, family, destination, caip10, ownerSignature],
  );
  return row ?? null;
}

/** Another wallet takes over, so payers of the old one need no warning. `null` if it is not in use. */
export async function replaceOwnerDestination(
  manager: EntityManager,
  scope: OwnerScope,
  id: string,
): Promise<{ readonly updatedAt: Date } | null> {
  return stopUsing(manager, scope, id, { from: ['active'], to: 'replaced' });
}

/** Payers of the wallet are warned from now on. `null` if they already were. */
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
    livemode: true,
    dedupeKey: `destination.changed:${action.id}`,
    data: {
      merchant_id: signed.merchantId,
      change: {
        id: action.id,
        ...change,
        signed_by: signed.account,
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
  { family, destination }: Pick<SignedWallet, 'family' | 'destination'>,
  limit: number,
): Promise<ChannelPayments> {
  const [newest, total] = await manager
    .createQueryBuilder(PaymentEntity, 'p')
    .where('p.merchant_id = :merchantId AND p.family = :family', { merchantId, family })
    .andWhere("p.destination = :destination AND p.kind = 'per_customer'", { destination })
    .orderBy('p.created_at', 'DESC')
    .limit(limit)
    .getManyAndCount();
  return { total, newest };
}
