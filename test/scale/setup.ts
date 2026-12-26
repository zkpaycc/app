import { PaymentEntity, createAppDataSource } from '@app/db';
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

export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  const stop = await startServices(LIVE_POSTGRES);
  const dataSource = createAppDataSource(process.env['DATABASE_URL'] ?? '');
  await dataSource.initialize();
  try {
    await dataSource.runMigrations();
    const isFilled = await dataSource.getRepository(PaymentEntity).exists();
    if (!isFilled) await writeHistory(dataSource, PAYMENTS);
  } finally {
    await dataSource.destroy();
  }
  return stop;
}
