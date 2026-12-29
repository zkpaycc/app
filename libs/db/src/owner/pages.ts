import type { OwnerScope } from './scope.js';

export interface GroupedRows {
  readonly table: string;
  readonly groups: readonly string[];
  readonly only?: string;
}

export interface Place {
  /** Microseconds since 1970. A JavaScript date would round what Postgres stores. */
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
