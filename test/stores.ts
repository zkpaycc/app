import { createAppDataSource } from '@app/db';
import type { DataSource } from 'typeorm';

/** The Postgres and the Valkey that `containers.ts` started, or those that you named. */
export const DATABASE_URL = urlOf('DATABASE_URL');
export const REDIS_URL = urlOf('REDIS_URL');

function urlOf(name: string): string {
  const url = process.env[name];
  if (url === undefined) throw new Error(`${name} is missing. The global setup of the suite sets it`);
  return url;
}

export async function openEmptyDatabase(url = DATABASE_URL): Promise<DataSource> {
  const dataSource = createAppDataSource(url);
  await dataSource.initialize();
  await dataSource.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await dataSource.runMigrations();
  return dataSource;
}
