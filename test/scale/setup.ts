import { PaymentEntity, createAppDataSource } from '@app/db';
import type { DataSource } from 'typeorm';
import { startServices } from '../containers.js';
import { writeHistory } from './history.js';

const PAYMENTS = Number(process.env['SCALE_PAYMENTS'] ?? 200_000);

/** The live database, a `db-custom-1-3840` with the settings that Cloud SQL gives it. */
const LIVE_POSTGRES = {
  cpus: 1,
  memoryGb: 3.75,
  settings: {
    shared_buffers: '1228MB',
    effective_cache_size: '1536MB',
  },
};

type Stop = () => Promise<void>;

export default function setup(): Promise<Stop | undefined> {
  return openHistory();
}

export async function openHistory(
  prepare: (empty: DataSource) => Promise<void> = async () => {},
): Promise<Stop | undefined> {
  const stop = await startServices(LIVE_POSTGRES);
  const dataSource = createAppDataSource(process.env['DATABASE_URL'] ?? '');
  await dataSource.initialize();
  try {
    await prepare(dataSource);
    await dataSource.runMigrations();
    const isFilled = await dataSource.getRepository(PaymentEntity).exists();
    if (!isFilled) await writeHistory(dataSource, PAYMENTS);
  } finally {
    await dataSource.destroy();
  }
  return stop;
}
