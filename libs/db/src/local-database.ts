import pg from 'pg';

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', 'postgres']);

/** Asks the driver for the host, as `?host=` in the query wins over the one before it. */
export function assertLocalDatabase(databaseUrl: string): void {
  if (!URL.canParse(databaseUrl)) throw new Error('DATABASE_URL is not a URL');
  const { host } = new pg.Client(databaseUrl);
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(`This is only for a database on this machine, not for ${host}`);
  }
}
