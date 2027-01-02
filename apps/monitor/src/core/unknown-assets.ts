import { toByteaText } from '@app/db';
import type { DataSource } from 'typeorm';
import type { CandidateTransfer } from './block-processor.js';

/** Anybody can make a token and send it any number of times, so a deposit keeps only the first. */
const MOST_PER_DEPOSIT = 100;

interface UnknownAssets {
  readonly dataSource: DataSource;
  readonly network: string;
  readonly candidates: readonly CandidateTransfer[];
  readonly isUnknown: (candidate: CandidateTransfer) => boolean;
}

/** Never leaves out one that is stored already, as it can have moved to another block. */
export async function leaveOutExcessUnknownAssets({
  dataSource,
  network,
  candidates,
  isUnknown,
}: UnknownAssets): Promise<readonly CandidateTransfer[]> {
  const unknown = new Set(candidates.filter(isUnknown));
  if (unknown.size === 0) return candidates;
  const [kept, stored] = await Promise.all([
    countPerDeposit(dataSource, [...unknown]),
    findStored(dataSource, network, [...unknown]),
  ]);
  return candidates.filter((candidate) => {
    if (!unknown.has(candidate) || stored.has(keyOf(candidate))) return true;
    const deposit = depositOf(candidate);
    const position = (kept.get(deposit) ?? 0) + 1;
    kept.set(deposit, position);
    return position <= MOST_PER_DEPOSIT;
  });
}

async function countPerDeposit(
  dataSource: DataSource,
  candidates: readonly CandidateTransfer[],
): Promise<Map<string, number>> {
  const rows = await dataSource.query<{ deposit: string; count: number }[]>(
    `SELECT deposit_bytes::text AS deposit, count(*)::int AS count FROM transfers
     WHERE match = 'unknown_asset' AND deposit_bytes = ANY($1::bytea[])
     GROUP BY deposit_bytes`,
    [[...new Set(candidates.map(depositOf))]],
  );
  return new Map(rows.map(({ deposit, count }) => [deposit, count]));
}

async function findStored(
  dataSource: DataSource,
  network: string,
  candidates: readonly CandidateTransfer[],
): Promise<ReadonlySet<string>> {
  const keys = candidates.map(({ txHash, source }) => ({ tx_hash: txHash, source }));
  const rows = await dataSource.query<Pick<CandidateTransfer, 'txHash' | 'source'>[]>(
    `SELECT tx_hash AS "txHash", source
     FROM jsonb_to_recordset($2::jsonb) AS arrival (tx_hash text, source text)
     JOIN transfers USING (tx_hash, source)
     WHERE network = $1 AND direction = 'in'`,
    [network, JSON.stringify(keys)],
  );
  return new Set(rows.map(keyOf));
}

const keyOf = ({ txHash, source }: Pick<CandidateTransfer, 'txHash' | 'source'>): string =>
  `${txHash} ${source}`;

const depositOf = ({ payment }: CandidateTransfer): string => toByteaText(payment.addressBytes);
