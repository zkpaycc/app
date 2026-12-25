import type { DataSource, EntityManager } from 'typeorm';
import { vi } from 'vitest';

/**
 * Sends requests while a change to the row they write is not committed yet. They have all read the
 * old row by the time they can write, so one that writes back more than its own columns loses a change.
 */
export async function sendDuring<T>(
  dataSource: DataSource,
  change: (manager: EntityManager) => Promise<unknown>,
  requests: readonly (() => PromiseLike<T>)[],
): Promise<T[]> {
  const answers = await dataSource.transaction(async (manager) => {
    await change(manager);
    const sent = Promise.all(requests.map(async (send) => send()));
    await waitForBlocked(dataSource, requests.length);
    return { sent };
  });
  return answers.sent;
}

export async function waitForBlocked(dataSource: DataSource, count: number): Promise<void> {
  await vi.waitUntil(async () => (await countWaiting(dataSource)) === count, {
    timeout: 10_000,
    interval: 10,
  });
}

async function countWaiting(dataSource: DataSource): Promise<number> {
  const [row] = await dataSource.query<{ waiting: number }[]>(
    `SELECT count(*)::int AS waiting FROM pg_stat_activity
     WHERE datname = current_database() AND wait_event_type = 'Lock'`,
  );
  return row?.waiting ?? 0;
}
