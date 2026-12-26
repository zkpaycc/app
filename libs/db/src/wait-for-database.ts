import { setTimeout as sleep } from 'node:timers/promises';
import type { StructuredLogger } from '@app/domain';
import { Client } from 'pg';
import { DatabaseUnreachableError, isDriverOutage } from './database-outage.js';

/** A new instance on Cloud Run can take a minute or more to reach the VPC. */
export const LONGEST_WAIT_MS = 180_000;
const CONNECT_TIMEOUT_MS = 10_000;
const RETRY_AFTER_MS = 1_000;

export async function waitForDatabase(url: string, logger: StructuredLogger): Promise<void> {
  const deadline = performance.now() + LONGEST_WAIT_MS;
  for (;;) {
    try {
      await connectOnce(url);
      return;
    } catch (error) {
      if (!isDriverOutage(error)) throw error;
      if (performance.now() >= deadline) throw new DatabaseUnreachableError(error);
      logger.warn('database_connection_failed', { error });
      await sleep(RETRY_AFTER_MS);
    }
  }
}

async function connectOnce(connectionString: string): Promise<void> {
  const client = new Client({ connectionString, connectionTimeoutMillis: CONNECT_TIMEOUT_MS });
  client.on('error', () => {});
  try {
    await client.connect();
  } finally {
    void client.end().catch(() => {});
  }
}
