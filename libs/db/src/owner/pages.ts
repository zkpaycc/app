import type { OwnerScope } from './scope.js';

/** In all SQL of the lists, `r` is a row of the table and `g` the group that it is in. */
export interface GroupedRows {
  readonly table: string;
  /** What the index of the list has between `merchant_id, livemode` and the order. */
  readonly groups: readonly string[];
  /** The rows of the list, when its index holds only some of the table. */
  readonly only?: string;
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

export function rowsOf(
  { table, only = 'true' }: GroupedRows,
  conditions: readonly string[],
): string {
  return `FROM ${table} r WHERE ${['r.merchant_id = :merchantId', only, ...conditions].join(' AND ')}`;
}

export function rowsOfGroup(rows: GroupedRows, conditions: readonly string[]): string {
  const isInGroup = ['livemode', ...rows.groups].map((column) => `r.${column} = g.${column}`);
  return rowsOf(rows, [...isInGroup, ...conditions]);
}

/** In the index every group is in the order of the list, so only the start of each is read. */
export function startOfEachGroup(
  rows: GroupedRows,
  onGroup: readonly string[],
  start: string,
): string {
  return `
    SELECT page.* FROM (${groupsOf(rows)}) AS g
    CROSS JOIN LATERAL (${start}) AS page
    WHERE ${['true', ...onGroup].join(' AND ')}`;
}

/** Jumps from one group to the next in the index, so more rows cost no more. */
function groupsOf(rows: GroupedRows): string {
  const columnsOf = (alias: string) => rows.groups.map((column) => `${alias}.${column}`).join(', ');
  const firstWith = (...conditions: string[]) => `
    SELECT r.livemode, ${columnsOf('r')} ${rowsOf(rows, conditions)}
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
