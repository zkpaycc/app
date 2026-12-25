import { RegistryProvider } from '@app/chain';
import { createLogger } from '@app/domain';
import { RelayModule, type RelayModuleOverrides } from '@app/relay';
import type { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export interface TestRelayOptions extends RelayModuleOverrides {
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly env?: Readonly<Record<string, string>>;
  readonly onLog?: (line: string) => void;
}

export async function startRelay({
  dataSource,
  redis,
  env = {},
  onLog = () => {},
  ...overrides
}: TestRelayOptions): Promise<RelayModule> {
  const relay = new RelayModule(
    {
      NODE_ENV: 'test',
      DATABASE_URL: process.env['DATABASE_URL'],
      REDIS_URL: process.env['REDIS_URL'],
      LOCAL_WEBHOOK_PRIVATE_KEYS: `0x${'07'.repeat(32)}`,
      RELAY_ALLOW_HTTP_LOCALHOST: 'true',
      RELAY_SIGNATURES_PER_SECOND: '1000',
      ...env,
    },
    overrides,
  );
  await relay.start({
    dataSource,
    redis,
    registry: new RegistryProvider({ nodeEnv: 'test' }),
    instanceId: 'relay-under-test',
    logger: createLogger('relay', { sink: onLog }),
  });
  return relay;
}
