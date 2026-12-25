import { randomUUID } from 'node:crypto';
import type { DataSource } from 'typeorm';
import { openHistory } from '../scale/setup.js';

const LOGIN = 'zkpay_app';

export default function setup(): Promise<(() => Promise<void>) | undefined> {
  return openHistory(createServiceLogin);
}

/** Has to exist before the first migration, which grants it what the services need. */
async function createServiceLogin(dataSource: DataSource): Promise<void> {
  const password = randomUUID();
  await dataSource.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${LOGIN}') THEN
        CREATE ROLE ${LOGIN};
      END IF;
    END
    $$;
    ALTER ROLE ${LOGIN} LOGIN PASSWORD '${password}';
  `);
  const url = new URL(process.env['DATABASE_URL'] ?? '');
  url.username = LOGIN;
  url.password = password;
  process.env['SERVICE_DATABASE_URL'] = url.toString();
}
