import type { DataSource } from 'typeorm';

/** Anybody can make a token and send it any number of times, so a deposit keeps only the first. */
const MOST_PER_DEPOSIT = 100;

interface Arrival {
  readonly match: string;
  readonly tx_hash: string;
  readonly source: string;
  /** Written as `toByteaText` does. */
  readonly deposit_bytes: string;
}

/** Never leaves out one that is stored already, as it can have moved to another block. */
export async function leaveOutExcessUnknownAssets<T extends Arrival>(
  dataSource: DataSource,
  arrivals: readonly T[],
): Promise<readonly T[]> {
  const unknown = arrivals.filter(isUnknown);
  if (unknown.length === 0) return arrivals;
  const [kept, stored] = await Promise.all([
    countPerDeposit(dataSource, unknown),
    findStored(dataSource, unknown),
  ]);
  return arrivals.filter((arrival) => {
    if (!isUnknown(arrival) || stored.has(keyOf(arrival))) return true;
    const position = (kept.get(arrival.deposit_bytes) ?? 0) + 1;
    kept.set(arrival.deposit_bytes, position);
    return position <= MOST_PER_DEPOSIT;
  });
}

async function countPerDeposit(
  dataSource: DataSource,
  arrivals: readonly Arrival[],
): Promise<Map<string, number>> {
  const rows = await dataSource.query<{ deposit: string; count: number }[]>(
    `SELECT deposit_bytes::text AS deposit, count(*)::int AS count FROM transfers
     WHERE match = 'unknown_asset' AND deposit_bytes = ANY($1::bytea[])
     GROUP BY deposit_bytes`,
    [[...new Set(arrivals.map((arrival) => arrival.deposit_bytes))]],
  );
  return new Map(rows.map(({ deposit, count }) => [deposit, count]));
}

async function findStored(
  dataSource: DataSource,
  arrivals: readonly Arrival[],
): Promise<ReadonlySet<string>> {
  const rows = await dataSource.query<Pick<Arrival, 'tx_hash' | 'source'>[]>(
    `SELECT tx_hash, source
     FROM jsonb_populate_recordset(NULL::transfers, $1::jsonb) AS arrival
     JOIN transfers USING (network, tx_hash, direction, source)`,
    [JSON.stringify(arrivals)],
  );
  return new Set(rows.map(keyOf));
}

const keyOf = ({ tx_hash, source }: Pick<Arrival, 'tx_hash' | 'source'>): string =>
  `${tx_hash} ${source}`;

const isUnknown = ({ match }: Arrival): boolean => match === 'unknown_asset';
