import { randomUUID } from 'node:crypto';
import { GenericContainer, Wait } from 'testcontainers';

const USER = 'zkpay';
const PASSWORD = randomUUID();
const POSTGRES_PORT = 5432;
const VALKEY_PORT = 6379;

export interface PostgresSize {
  readonly cpus: number;
  readonly memoryGb: number;
  readonly settings: Readonly<Record<string, string>>;
}

export default function setup(): Promise<(() => Promise<void>) | undefined> {
  return startServices();
}

/** Starts the Postgres and Valkey the tests run against, unless the environment names others. */
export async function startServices(
  size?: PostgresSize,
): Promise<(() => Promise<void>) | undefined> {
  if (process.env['DATABASE_URL'] !== undefined && process.env['REDIS_URL'] !== undefined) {
    return undefined;
  }
  const [postgres, valkey] = await Promise.all([
    postgresOf(size).start(),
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

function postgresOf(size: PostgresSize | undefined): GenericContainer {
  const postgres = new GenericContainer('postgres:18.6')
    .withEnvironment({ POSTGRES_USER: USER, POSTGRES_PASSWORD: PASSWORD, POSTGRES_DB: USER })
    .withExposedPorts(POSTGRES_PORT)
    // The image starts Postgres once to set it up and then again to serve.
    .withWaitStrategy(Wait.forLogMessage(/ready to accept connections/, 2));
  if (size === undefined) return postgres;
  return postgres
    .withResourcesQuota({ cpu: size.cpus, memory: size.memoryGb })
    .withSharedMemorySize(size.memoryGb * 1024 ** 3)
    .withCommand(
      Object.entries(size.settings).flatMap(([name, value]) => ['-c', `${name}=${value}`]),
    );
}
