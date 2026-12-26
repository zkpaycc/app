import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  parseApiConfig,
  parseDatabaseConfig,
  parseMonitorConfig,
  parseReadinessConfig,
  parseRelayConfig,
  parseSweeperConfig,
  parseWorkerConfig,
} from './config.js';
import { PUBLIC_SECRETS_SHA256, assertNoPublicSecret } from './secrets-guard.js';

const ANVIL_FIRST_KEY = 'ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ANVIL_PHRASE = 'test test test test test test test test test test test junk';
const COMPOSE_JWT_SECRET = 'local-dev-only-jwt-secret-not-for-production-use-64-bytes-000000';

const composeFile = readFileSync(new URL('../../../docker-compose.yml', import.meta.url), 'utf8');
const SECRET_SETTING = /^ +(\w*(?:SECRET|PEPPER|PASSWORD|KEYS?|TOKEN)|DATABASE_URL): (\S+)$/gm;
const composeSecrets = [...composeFile.matchAll(SECRET_SETTING)].map(([, name = '', value = '']) => ({
  name,
  value,
}));

const check = (value: string) => () => {
  assertNoPublicSecret({ PORT: '3000', JWT_SECRET: value });
};

describe('assertNoPublicSecret', () => {
  it('takes secrets of its own, and settings that are not set', () => {
    expect(() => {
      assertNoPublicSecret({
        JWT_SECRET: 'k'.repeat(48),
        DATABASE_URL: 'postgres://zkpay:own@db/zkpay',
        REDIS_URL: 'redis://:50%of@valkey',
        RPC_CONFIG_JSON: undefined,
      });
    }).not.toThrow();
  });

  it.each([
    ["anvil's phrase", ANVIL_PHRASE],
    ["anvil's phrase on several lines", ANVIL_PHRASE.replaceAll(' ', '\n')],
    ["anvil's first key", ANVIL_FIRST_KEY],
    ["anvil's first key with 0x", `0x${ANVIL_FIRST_KEY}`],
    ["anvil's first key in capital letters", ANVIL_FIRST_KEY.toUpperCase()],
    ['a public secret with a line break after it', `${COMPOSE_JWT_SECRET}\n`],
    ['a public secret in the quotes that `docker run --env-file` keeps', `"${COMPOSE_JWT_SECRET}"`],
    ['the first password of the api role', 'postgres://a:bootstrap-rotated-out-of-band-immediately-app@db/z'],
    ['the first password of the migrate role', 'bootstrap-rotated-out-of-band-immediately-migrate'],
    ['a public password with an escaped letter in it', 'postgres://a:zkpay%5Fdev%5Fpassword@db/z'],
  ])('refuses %s, and does not repeat it', (_, value) => {
    expect(check(value)).toThrow(/^Config error: JWT_SECRET holds a secret that is public$/);
  });

  it('knows the retired phrase, by its hash only', () => {
    expect(Object.values(PUBLIC_SECRETS_SHA256)).toContain(
      'e488f226c1f5478749524bfdbbf034a1b1e0d0266d55a278bdcd265a4b122e3e',
    );
  });
});

describe('docker-compose.yml', () => {
  it('has the secrets that the next test reads from it', () => {
    expect([...new Set(composeSecrets.map(({ name }) => name))]).toEqual([
      'POSTGRES_PASSWORD',
      'DATABASE_URL',
      'JWT_SECRET',
      'IP_HASH_PEPPER',
      'LOCAL_WEBHOOK_PRIVATE_KEYS',
    ]);
  });

  it.each(composeSecrets)('has a $name that production refuses', ({ name, value }) => {
    expect(() => {
      assertNoPublicSecret({ [name]: value });
    }).toThrow(name);
  });
});

describe.each([
  ['api', parseApiConfig],
  ['migrate', parseDatabaseConfig],
  ['monitor', parseMonitorConfig],
  ['sweeper', parseSweeperConfig],
  ['relay', parseRelayConfig],
  ['worker', parseWorkerConfig],
  ['check-readiness', parseReadinessConfig],
])('the settings of %s', (_, parse) => {
  const production = {
    NODE_ENV: 'production',
    DATABASE_URL: 'postgres://zkpay:own@db.internal/zkpay',
    REDIS_URL: 'redis://valkey.internal:6379',
    JWT_SECRET: 'k'.repeat(48),
    IP_HASH_PEPPER: 'c'.repeat(64),
    SIGNER_BACKEND: 'kms',
    RPC_CONFIG_PATH: '/config/rpc.json',
  };
  const withPublicPassword = {
    ...production,
    DATABASE_URL: 'postgres://zkpay:zkpay_dev_password@db.internal/zkpay',
  };

  it('are fine in production with secrets of their own', () => {
    expect(() => parse(production)).not.toThrow();
  });

  it('may not hold a public secret in production', () => {
    expect(() => parse(withPublicPassword)).toThrow('DATABASE_URL holds a secret that is public');
  });

  it('may hold one on a developer machine', () => {
    expect(() => parse({ ...withPublicPassword, NODE_ENV: 'development' })).not.toThrow();
  });
});
