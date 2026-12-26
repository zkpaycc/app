import type { EntityManager } from 'typeorm';

export async function countReadRows(
  manager: EntityManager,
  work: () => Promise<unknown>,
): Promise<number> {
  const before = await countSoFar(manager);
  await work();
  return (await countSoFar(manager)) - before;
}

async function countSoFar(manager: EntityManager): Promise<number> {
  const [{ rows } = { rows: 0 }] = await manager.query<{ rows: number }[]>(
    `SELECT coalesce(sum(seq_tup_read + idx_tup_fetch), 0)::int AS rows
     FROM pg_stat_xact_user_tables`,
  );
  return rows;
}
