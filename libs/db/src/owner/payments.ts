import type { PaymentException, PaymentResolution } from '@app/domain';
import { IsNull, type EntityManager } from 'typeorm';
import { PaymentEntity, WebhookEndpointEntity } from '../entities/index.js';
import {
  PLACE_TIME,
  conditionsFor,
  readableModes,
  rowsOf,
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

export interface PaymentSearch {
  readonly referenceId: string;
  readonly ref: string | null;
  readonly digest: Buffer | null;
  readonly addresses: readonly { readonly family: string; readonly address: string }[];
  readonly transactions: readonly { readonly network: string; readonly txHash: string }[];
}

export interface PaymentFilter {
  readonly livemode?: boolean | undefined;
  readonly status?: string | undefined;
  readonly kind?: string | undefined;
  readonly network?: string | undefined;
  readonly assets?: readonly string[] | undefined;
  readonly createdFrom?: Date | undefined;
  readonly createdBefore?: Date | undefined;
  readonly referenceId?: string | undefined;
  readonly exception?: PaymentException | 'partial' | 'any' | undefined;
  readonly search?: PaymentSearch | undefined;
}

export interface PaymentDecision {
  readonly resolution: PaymentResolution | null;
}

const PAYMENTS: GroupedRows = { table: 'payments', groups: ['status', 'asset', 'kind'] };

const IS_UNDECIDED = `r.resolution IS NULL
  AND (cardinality(r.exceptions) > 0 OR r.amount_status = 'partial')`;

const UNDECIDED: GroupedRows = {
  table: 'payments',
  groups: ['amount_status', 'exceptions'],
  only: IS_UNDECIDED,
};

const IS_AFTER = `(r.created_at, r.digest) < (${PLACE_TIME}, :placeKey::bytea)`;

const conditionsOnGroup = (filter: PaymentFilter, alias: 'g' | 'r'): string[] =>
  conditionsFor(filter, {
    status: `${alias}.status = :status`,
    kind: `${alias}.kind = :kind`,
    network: alias === 'r' ? 'r.network = :network' : `split_part(g.asset, '/', 1) = :network`,
    assets: `${alias}.asset = ANY(:assets)`,
  });

const WAYS_TO_FIND = [
  'lower(r.reference_id) = lower(:searchedReference)',
  'r.ref = :searchedRef',
  'r.digest = :searchedDigest',
  `(r.family, r.watch_address) IN (
     SELECT * FROM unnest(:searchedFamilies::text[], :searchedAddresses::text[])
   )`,
  `r.digest IN (
     SELECT t.digest FROM transfers t
     JOIN unnest(:searchedNetworks::text[], :searchedHashes::text[]) AS searched (network, tx_hash)
       USING (network, tx_hash)
   )`,
];

export async function listOwnerPayments(
  manager: EntityManager,
  scope: OwnerScope,
  filter: PaymentFilter,
  { limit, after }: PageRequest,
): Promise<Page<PaymentEntity>> {
  const { search, livemode, ...asked } = filter;
  const onRow = [
    ...conditionsFor(filter, {
      createdFrom: 'r.created_at >= :createdFrom',
      createdBefore: 'r.created_at < :createdBefore',
      referenceId: 'lower(r.reference_id) = lower(:referenceId) AND r.reference_id = :referenceId',
    }),
    ...(after === undefined ? [] : [IS_AFTER]),
  ];
  const { entities, raw } = await manager
    .createQueryBuilder(PaymentEntity, 'r')
    .addSelect(toPlaceTime('r.created_at'), 'time')
    .addSelect('r.digest::text', 'key')
    .where(
      `r.digest IN (
         SELECT r.digest FROM (${candidatesFor(filter, onRow)}) AS r
         ORDER BY r.created_at DESC, r.digest DESC LIMIT :rows
       )`,
      {
        ...asked,
        ...(search === undefined ? {} : parametersOf(search)),
        merchantId: scope.merchantId,
        modes: readableModes(scope, livemode),
        rows: limit + 1,
        placeTime: after?.time,
        placeKey: after?.key,
      },
    )
    .orderBy('r.created_at', 'DESC')
    .addOrderBy('r.digest', 'DESC')
    .getRawAndEntities<Place>();
  const places = raw.map(({ time, key }) => ({ time, key }));
  return toPage(entities, places, limit);
}

export async function getOwnerPaymentByDigest(
  manager: EntityManager,
  scope: OwnerScope,
  digest: Buffer,
): Promise<PaymentEntity | null> {
  return manager
    .createQueryBuilder(PaymentEntity, 'p')
    .where('p.digest = :digest AND p.merchant_id = :merchantId AND p.livemode = ANY(:modes)', {
      digest,
      merchantId: scope.merchantId,
      modes: readableModes(scope),
    })
    .getOne();
}

import type { NewPayment } from '../new-payments.js';
import { lockMerchantChannelKey } from './merchant.js';

export async function storeOrReuseChannel(
  manager: EntityManager,
  scope: OwnerScope,
  key: {
    readonly livemode: boolean;
    readonly network: string;
    readonly asset: string;
    readonly referenceId: string;
    readonly destination: Buffer;
  },
  payment: NewPayment,
  webhookUrl?: string,
): Promise<
  | { readonly payment: PaymentEntity; readonly outcome: 'created' }
  | {
      readonly payment: PaymentEntity;
      readonly outcome: 'found';
      readonly existingWebhookUrl: string | null | undefined;
    }
> {
  const { merchantId } = scope;
  await lockMerchantChannelKey(manager, merchantId, key.referenceId);
  const existing = await findReusableChannel(manager, {
    merchantId,
    anchor: payment.anchor,
    amount: payment.amount,
    quoteExpiry: payment.quoteExpiry,
    ...key,
  });
  if (existing !== null) {
    const existingWebhookUrl =
      webhookUrl === undefined ? undefined : await readWebhookUrl(manager, existing.digest);
    return { payment: existing, outcome: 'found', existingWebhookUrl };
  }
  await manager
    .createQueryBuilder()
    .insert()
    .into(PaymentEntity)
    .values(payment)
    .execute();
  if (webhookUrl !== undefined) {
    await manager.insert(WebhookEndpointEntity, { paymentDigest: payment.digest, url: webhookUrl });
  }
  const saved = await manager.findOneByOrFail(PaymentEntity, { digest: payment.digest });
  return { payment: saved, outcome: 'created' };
}

async function readWebhookUrl(manager: EntityManager, paymentDigest: Buffer): Promise<string | null> {
  const endpoint = await manager.findOneBy(WebhookEndpointEntity, {
    paymentDigest,
    deletedAt: IsNull(),
  });
  return endpoint?.url ?? null;
}

async function findReusableChannel(
  manager: EntityManager,
  key: {
    readonly merchantId: string;
    readonly livemode: boolean;
    readonly network: string;
    readonly anchor: Buffer;
    readonly amount: string | null;
    readonly quoteExpiry: Date | null;
    readonly asset: string;
    readonly referenceId: string;
    readonly destination: Buffer;
  },
): Promise<PaymentEntity | null> {
  return manager
    .createQueryBuilder(PaymentEntity, 'p')
    .where(
      `p.merchant_id = :merchantId
       AND p.kind = 'per_customer'
       AND p.network = :network
       AND p.anchor = :anchor
       AND p.asset = :asset
       AND p.reference_id = :referenceId
       AND p.destination = :destination
       AND p.amount IS NOT DISTINCT FROM :amount
       AND p.quote_expiry IS NOT DISTINCT FROM :quoteExpiry`,
      key,
    )
    .orderBy('p.created_at', 'DESC')
    .addOrderBy('p.digest', 'DESC')
    .getOne();
}

export async function decideOwnerPayment(
  manager: EntityManager,
  scope: OwnerScope,
  digest: Buffer,
  { resolution }: PaymentDecision,
): Promise<PaymentEntity | null> {
  await manager
    .createQueryBuilder()
    .update(PaymentEntity)
    .set({ resolution, updatedAt: () => 'now()' })
    .where('digest = :digest AND merchant_id = :merchantId AND livemode = ANY(:modes)', {
      digest,
      merchantId: scope.merchantId,
      modes: readableModes(scope),
    })
    .execute();
  return getOwnerPaymentByDigest(manager, scope, digest);
}

function candidatesFor(filter: PaymentFilter, onRow: readonly string[]): string {
  const { referenceId, exception, search } = filter;
  const isNamed = referenceId !== undefined || search !== undefined;
  if (!isNamed && exception === undefined) {
    return newestOfEachGroup(PAYMENTS, conditionsOnGroup(filter, 'g'), onRow);
  }
  if (!isNamed) {
    const conditions = [...conditionsOnGroup(filter, 'r'), ...onRow];
    return newestOfEachGroup(UNDECIDED, conditionsOnException(filter, 'g'), conditions);
  }
  const conditions = [
    ...conditionsOnGroup(filter, 'r'),
    ...(exception === undefined ? [] : [IS_UNDECIDED, ...conditionsOnException(filter, 'r')]),
    ...onRow,
  ];
  if (search === undefined) return newestOfEachMode(conditions);
  return WAYS_TO_FIND.map((way) => `(${newestOfEachMode([way, ...conditions])})`).join(' UNION ');
}

function newestOfEachMode(conditions: readonly string[]): string {
  const rows = rowsOf(PAYMENTS, ['r.livemode = g.livemode', ...conditions]);
  return `
    SELECT page.* FROM unnest(:modes::boolean[]) AS g (livemode)
    CROSS JOIN LATERAL (${newest(rows)}) AS page`;
}

function newestOfEachGroup(
  payments: GroupedRows,
  onGroup: readonly string[],
  onRow: readonly string[],
): string {
  return startOfEachGroup(payments, onGroup, newest(rowsOfGroup(payments, onRow)));
}

function newest(rows: string): string {
  return `
    SELECT r.digest, r.created_at ${rows}
    ORDER BY r.created_at DESC, r.digest DESC LIMIT :rows`;
}

function conditionsOnException({ exception }: PaymentFilter, alias: 'g' | 'r'): string[] {
  switch (exception) {
    case undefined:
    case 'any':
      return [];
    case 'partial':
      return [`${alias}.amount_status = 'partial'`];
    default:
      return [`:exception = ANY(${alias}.exceptions)`];
  }
}

function parametersOf({ referenceId, ref, digest, addresses, transactions }: PaymentSearch) {
  return {
    searchedReference: referenceId,
    searchedRef: ref,
    searchedDigest: digest,
    searchedFamilies: addresses.map(({ family }) => family),
    searchedAddresses: addresses.map(({ address }) => address),
    searchedNetworks: transactions.map(({ network }) => network),
    searchedHashes: transactions.map(({ txHash }) => txHash),
  };
}
