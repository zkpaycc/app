import type { DataSource } from 'typeorm';

/** Anybody can make a token and send it any number of times, so a deposit keeps only the first. */
const MOST_PER_DEPOSIT = 100;

interface Arrival {
  readonly match: string;
  /** Written as `toByteaText` does. */
  readonly deposit_bytes: string;
}

export async function leaveOutExcessUnknownAssets<T extends Arrival>(
  dataSource: DataSource,
  arrivals: readonly T[],
): Promise<readonly T[]> {
  const deposits = new Set(arrivals.filter(isUnknown).map((arrival) => arrival.deposit_bytes));
  if (deposits.size === 0) return arrivals;
  const rows = await dataSource.query<{ deposit: string; stored: number }[]>(
    `SELECT deposit_bytes::text AS deposit, count(*)::int AS stored FROM transfers
     WHERE match = 'unknown_asset' AND deposit_bytes = ANY($1::bytea[])
     GROUP BY deposit_bytes`,
    [[...deposits]],
  );
  const kept = new Map(rows.map(({ deposit, stored }) => [deposit, stored]));
  return arrivals.filter((arrival) => {
    if (!isUnknown(arrival)) return true;
    const position = (kept.get(arrival.deposit_bytes) ?? 0) + 1;
    kept.set(arrival.deposit_bytes, position);
    return position <= MOST_PER_DEPOSIT;
  });
}

const isUnknown = ({ match }: Arrival): boolean => match === 'unknown_asset';
