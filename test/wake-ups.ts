import { EVENTS_CHANNEL } from '@app/db';
import { Client } from 'pg';
import { DATABASE_URL } from './stores.js';

/** How often the work tells the relay that there is something to send. */
export async function countWakeUps(work: () => Promise<unknown>): Promise<number> {
  const listener = new Client({ connectionString: DATABASE_URL });
  let count = 0;
  listener.on('notification', () => {
    count += 1;
  });
  await listener.connect();
  await listener.query(`LISTEN ${EVENTS_CHANNEL}`);
  await work();
  // What was announced before a query arrives before its answer.
  await listener.query('SELECT 1');
  await listener.end();
  return count;
}
