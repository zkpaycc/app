import type { EntityManager, EntityTarget, ObjectLiteral } from 'typeorm';
import type { OwnerScope } from './scope.js';

export interface GroupedRows {
  readonly table: string;
  /** What the index of the list has between `merchant_id, livemode` and the order. */
  readonly groups: readonly string[];
  /** The rows of the list, when its index holds only some of the table. */
  readonly only?: string;
}

export interface OwnerList<Row extends ObjectLiteral> extends GroupedRows {
  readonly entity: EntityTarget<Row>;
  readonly time: string;
  readonly key: string;
}

export interface Place {
  /** Microseconds since 1970, as exact as Postgres stores a time. A JavaScript date would round it. */
  readonly time: string;
  readonly key: string;
}

export const PLACE_TIME = `timestamptz 'epoch' + :placeTime * interval '1 microsecond'`;

export const toPlaceTime = (time: string): string =>
  `(extract(epoch FROM ${time}) * 1000000)::bigint::text`;

export interface PageRequest<After = Place> {
  readonly limit: number;
  readonly after?: After | undefined;
}

export interface Page<Row, Next = Place> {
  readonly rows: readonly Row[];
  readonly next: Next | null;
}

/** `found` has one row more than the page when the list goes on, and `places` belong to its rows. */
export function toPage<Row, Next>(
  found: readonly Row[],
  places: readonly Next[],
  limit: number,
): Page<Row, Next> {
  const last = found.length > limit ? places[limit - 1] : undefined;
  return { rows: found.slice(0, limit), next: last ?? null };
}

interface ListQuery {
  readonly livemode: boolean | undefined;
  /** Finds the keys and times of the page, and may find more. */
  readonly candidates: string;
  readonly parameters: ObjectLiteral;
}

/** In all of this SQL, `r` is a row and `g` the group that it is in. */
export async function readPage<Row extends ObjectLiteral>(
  manager: EntityManager,
  { entity, time, key }: OwnerList<Row>,
  scope: OwnerScope,
  { limit, after }: PageRequest,
  { livemode, candidates, parameters }: ListQuery,
): Promise<Page<Row>> {
  const { entities, raw } = await manager
    .createQueryBuilder(entity, 'r')
    .addSelect(toPlaceTime(`r.${time}`), 'place_time')
    .addSelect(`r.${key}::text`, 'place_key')
    .where(
      `r.${key} IN (
         SELECT r.${key} FROM (${candidates}) AS r
         ORDER BY r.${time} DESC, r.${key} DESC LIMIT :rows
       )`,
      {
        ...parameters,
        merchantId: scope.merchantId,
        modes: readableModes(scope, livemode),
        rows: limit + 1,
        placeTime: after?.time,
        placeKey: after?.key,
      },
    )
    .orderBy(`r.${time}`, 'DESC')
    .addOrderBy(`r.${key}`, 'DESC')
    .getRawAndEntities<{ place_time: string; place_key: string }>();
  const places = raw.map((row) => ({ time: row.place_time, key: row.place_key }));
  return toPage(entities, places, limit);
}

export function readableModes({ testMode }: OwnerScope, livemode?: boolean): boolean[] {
  const allowed = testMode === null ? [true, false] : [!testMode];
  return allowed.filter((mode) => livemode === undefined || mode === livemode);
}

export function conditionsFor<Filter extends object>(
  filter: Filter,
  conditions: Readonly<Partial<Record<keyof Filter, string>>>,
): string[] {
  return Object.entries<string | undefined>(conditions).flatMap(([name, condition]) =>
    condition === undefined || filter[name as keyof Filter] === undefined ? [] : [condition],
  );
}

export function isAfter<Row extends ObjectLiteral>(
  { time, key }: OwnerList<Row>,
  { after }: PageRequest,
): string[] {
  return after === undefined ? [] : [`(r.${time}, r.${key}) < (${PLACE_TIME}, :placeKey::bytea)`];
}

export function rowsOf(
  { table, only = 'true' }: GroupedRows,
  conditions: readonly string[],
): string {
  return `FROM ${table} r WHERE ${['r.merchant_id = :merchantId', only, ...conditions].join(' AND ')}`;
}

function newest<Row extends ObjectLiteral>(
  list: OwnerList<Row>,
  conditions: readonly string[],
): string {
  const { time, key } = list;
  return `
    SELECT r.${key}, r.${time} ${rowsOf(list, conditions)}
    ORDER BY r.${time} DESC, r.${key} DESC LIMIT :rows`;
}

/** For an index that is in the order of the list within each mode. */
export function newestOfEachMode<Row extends ObjectLiteral>(
  list: OwnerList<Row>,
  onRow: readonly string[],
): string {
  return `
    SELECT page.* FROM unnest(:modes::boolean[]) AS g (livemode)
    CROSS JOIN LATERAL (${newest(list, ['r.livemode = g.livemode', ...onRow])}) AS page`;
}

/** In the index every group is in the order of the list, so only the start of each is read. */
export function newestOfEachGroup<Row extends ObjectLiteral>(
  list: OwnerList<Row>,
  onGroup: readonly string[],
  onRow: readonly string[],
): string {
  const isInGroup = ['livemode', ...list.groups].map((column) => `r.${column} = g.${column}`);
  return `
    SELECT page.* FROM (${groupsOf(list)}) AS g
    CROSS JOIN LATERAL (${newest(list, [...isInGroup, ...onRow])}) AS page
    WHERE ${['true', ...onGroup].join(' AND ')}`;
}

/** Jumps from one group to the next in the index, so more rows cost no more. */
export function groupsOf(list: GroupedRows): string {
  const columnsOf = (alias: string) => list.groups.map((column) => `${alias}.${column}`).join(', ');
  const firstWith = (...conditions: string[]) => `
    SELECT r.livemode, ${columnsOf('r')} ${rowsOf(list, conditions)}
    ORDER BY ${columnsOf('r')} LIMIT 1`;
  const isNext = `(${columnsOf('r')}) > (${columnsOf('last')})`;
  return `
    WITH RECURSIVE combination AS (
      SELECT found.* FROM unnest(:modes::boolean[]) AS mode (livemode)
      CROSS JOIN LATERAL (${firstWith('r.livemode = mode.livemode')}) AS found
      UNION ALL
      SELECT found.* FROM combination AS last
      CROSS JOIN LATERAL (${firstWith('r.livemode = last.livemode', isNext)}) AS found
    )
    SELECT * FROM combination`;
}
