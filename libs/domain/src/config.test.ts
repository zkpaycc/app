import { describe, expect, it } from 'vitest';
import { parseApiConfig, parseRelayConfig, parseSweeperConfig } from './config.js';

const STORES = {
  DATABASE_URL: 'postgres://zkpay:pass@db.internal:5432/zkpay',
  REDIS_URL: 'redis://redis.internal:6379',
};
const API_ENV = {
  ...STORES,
  NODE_ENV: 'production',
  JWT_SECRET: 'b'.repeat(48),
  IP_HASH_PEPPER: 'c'.repeat(64),
};

describe('the configuration of a process', () => {
  it('names the variable that is missing', () => {
    const { DATABASE_URL: _, ...env } = API_ENV;

    expect(() => parseApiConfig(env)).toThrow(/DATABASE_URL/);
  });

  it.each([
    ['REGISTRY_OVERRIDE_PATH', () => parseApiConfig({ ...API_ENV, REGISTRY_OVERRIDE_PATH: '/tmp/a.json' })],
    [
      'SIGNER_BACKEND',
      () => parseSweeperConfig({ ...STORES, NODE_ENV: 'production', SIGNER_BACKEND: 'local-dev' }),
    ],
    [
      'RELAY_ALLOW_HTTP_LOCALHOST',
      () =>
        parseRelayConfig({
          ...STORES,
          NODE_ENV: 'production',
          SIGNER_BACKEND: 'kms',
          RELAY_ALLOW_HTTP_LOCALHOST: 'true',
        }),
    ],
  ])('refuses the development setting %s in production', (name, parse) => {
    expect(parse).toThrow(new RegExp(name));
  });

  it.each([
    ['fewer than 32 bytes', 'c'.repeat(62)],
    ['half a byte at its end, which would not count', 'c'.repeat(65)],
  ])('refuses a pepper with %s', (_, IP_HASH_PEPPER) => {
    expect(() => parseApiConfig({ ...API_ENV, IP_HASH_PEPPER })).toThrow(/IP_HASH_PEPPER/);
  });
});
