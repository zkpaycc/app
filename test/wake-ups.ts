import { EVENTS_CHANNEL } from '@app/db';
import { Client } from 'pg';
import { DATABASE_URL } from './stores.js';

export async function countWakeUps(work: () => Promise<unknown>): Promise<number> {
  const listener = new Client({ connectionString: DATABASE_URL });
  let count = 0;
  listener.on('notification', () => {
    count += 1;
  });
  await listener.connect();
  await listener.query(`LISTEN ${EVENTS_CHANNEL}`);
  await work();
  // Postgres sends what was announced before a query ahead of its answer.
  await listener.query('SELECT 1');
  await listener.end();
  return count;
}
