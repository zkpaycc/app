import { randomUUID } from 'node:crypto';
import { GenericContainer, Wait } from 'testcontainers';

const USER = 'zkpay';
const PASSWORD = randomUUID();
const POSTGRES_PORT = 5432;
const VALKEY_PORT = 6379;

/** Starts the Postgres and Valkey the tests run against, unless the environment names others. */
export default async function setup(): Promise<(() => Promise<void>) | undefined> {
  if (process.env['DATABASE_URL'] !== undefined && process.env['REDIS_URL'] !== undefined) {
    return undefined;
  }
  const [postgres, valkey] = await Promise.all([
    new GenericContainer('postgres:18.6')
      .withEnvironment({ POSTGRES_USER: USER, POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: USER })
      .withExposedPorts(POSTGRES_PORT)
      // The image starts Postgres once to set it up and then again to serve.
      .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2))
      .start(),
    new GenericContainer('valkey/valkey:9.1.5').withExposedPorts(VALKEY_PORT).start(),
  ]);
  const postgresHost = `${postgres.getHost()}:${String(postgres.getMappedPort(POSTGRES_PORT))}`;
  const valkeyHost = `${valkey.getHost()}:${String(valkey.getMappedPort(VALKEY_PORT))}`;
  process.env['DATABASE_URL'] = `postgresql://${USER}:${PASSWORD}@${postgresHost}/${USER}`;
  process.env['REDIS_URL'] = `redis://${valkeyHost}`;
  return async () => {
    await Promise.all([postgres.stop(), valkey.stop()]);
  };
}
