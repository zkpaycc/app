import type { PaymentException, PaymentResolution } from '@app/domain';
import type { EntityManager } from 'typeorm';
import { PaymentEntity } from '../entities/index.js';
import {
  conditionsFor,
  isAfter,
  newestOfEachGroup,
  newestOfEachMode,
  readPage,
  readableModes,
  type OwnerList,
  type Page,
  type PageRequest,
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
  /** Only payments that still need a decision from the merchant. */
  readonly exception?: PaymentException | 'partial' | 'any' | undefined;
  readonly search?: PaymentSearch | undefined;
}

export interface PaymentDecision {
  readonly resolution: PaymentResolution | null;
  readonly refundTxHash: string | null;
}

const PAYMENTS: OwnerList<PaymentEntity> = {
  entity: PaymentEntity,
  table: 'payments',
  groups: ['status', 'asset', 'kind'],
  time: 'created_at',
  key: 'digest',
  keyType: 'bytea',
};

const IS_UNDECIDED = `r.resolution IS NULL
  AND (cardinality(r.exceptions) > 0 OR r.amount_status = 'partial')`;

/** Behind the order of the list, its index has every column that `conditionsOnGroup` can ask for. */
const UNDECIDED: OwnerList<PaymentEntity> = {
  ...PAYMENTS,
  groups: ['amount_status', 'exceptions'],
  only: IS_UNDECIDED,
};

const conditionsOnGroup = (filter: PaymentFilter, alias: 'g' | 'r'): string[] =>
  conditionsFor(filter, {
    status: `${alias}.status = :status`,
    kind: `${alias}.kind = :kind`,
    network: alias === 'r' ? 'r.network = :network' : `split_part(g.asset, '/', 1) = :network`,
    assets: `${alias}.asset = ANY(:assets)`,
  });

/** Each has an index of its own. */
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
  page: PageRequest,
): Promise<Page<PaymentEntity>> {
  const { search, livemode, ...asked } = filter;
  const onRow = [
    ...conditionsFor(filter, {
      createdFrom: 'r.created_at >= :createdFrom',
      createdBefore: 'r.created_at < :createdBefore',
      referenceId: 'lower(r.reference_id) = lower(:referenceId) AND r.reference_id = :referenceId',
    }),
    ...isAfter(PAYMENTS, page),
  ];
  return readPage(manager, PAYMENTS, scope, page, {
    livemode,
    candidates: candidatesFor(filter, onRow),
    parameters: { ...asked, ...(search === undefined ? {} : parametersOf(search)) },
  });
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

export async function decideOwnerPayment(
  manager: EntityManager,
  scope: OwnerScope,
  digest: Buffer,
  { resolution, refundTxHash }: PaymentDecision,
): Promise<PaymentEntity | null> {
  await manager
    .createQueryBuilder()
    .update(PaymentEntity)
    .set({ resolution, refundTxHash, updatedAt: () => 'now()' })
    .where('digest = :digest AND merchant_id = :merchantId AND livemode = ANY(:modes)', {
      digest,
      merchantId: scope.merchantId,
      modes: readableModes(scope),
    })
    .execute();
  return getOwnerPaymentByDigest(manager, scope, digest);
}

/** A name leads to few payments. Everything else is read group by group. */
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
  if (search === undefined) return newestOfEachMode(PAYMENTS, conditions);
  return WAYS_TO_FIND.map((way) => `(${newestOfEachMode(PAYMENTS, [way, ...conditions])})`).join(
    ' UNION ',
  );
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
