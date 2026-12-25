import { describe, expect, it } from 'vitest';
import {
  parseApiConfig,
  parseDailyGasFeeCapsJson,
  parseRelayConfig,
  parseSweeperConfig,
  parseWorkerConfig,
} from './config.js';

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

  it('takes an empty variable as one that is not set', () => {
    expect(parseApiConfig({ ...API_ENV, REDIS_TLS_CA_CERT: '   ' }).REDIS_TLS_CA_CERT).toBeUndefined();
  });

  it('says when only test networks may be enabled', () => {
    expect(parseApiConfig({ ...API_ENV, NETWORK_ENV: 'testnet' }).testnetOnly).toBe(true);
  });

  it('reads what a day of gas may cost on each network, and where operator money goes', () => {
    const sweeper = parseSweeperConfig({
      ...STORES,
      NODE_ENV: 'test',
      SWEEPER_DAILY_GAS_FEE_CAPS_JSON: '{"eip155:84532":"50000000000000000"}',
      SIGNER_EVACUATE_TO: '0x1111111111111111111111111111111111111111',
    });

    expect(sweeper).toMatchObject({
      dailyGasFeeCaps: { 'eip155:84532': 50_000_000_000_000_000n },
      signerEvacuateTo: '0x1111111111111111111111111111111111111111',
    });
  });

  it('refuses gas costs below zero', () => {
    expect(() => parseDailyGasFeeCapsJson('{"eip155:1":"-10"}')).toThrow(/non-negative integer/);
  });

  it('keeps the webhook keys in their order, each once', () => {
    const [older, newer] = [1, 2].map(
      (version) => `projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/${String(version)}`,
    );

    const relay = parseRelayConfig({
      ...STORES,
      NODE_ENV: 'test',
      SIGNER_BACKEND: 'kms',
      KMS_WEBHOOK_KEY_NAMES: [newer, older, newer].join(','),
    });

    expect(relay.kmsWebhookKeyNames).toEqual([newer, older]);
  });

  it('gives the sweeper and the relay a key of their own from one environment', () => {
    const operatorKey = `0x${'1'.repeat(64)}`;
    const webhookKey = `0x${'2'.repeat(64)}`;
    const env = {
      ...STORES,
      NODE_ENV: 'test',
      LOCAL_EVM_PRIVATE_KEY: operatorKey,
      LOCAL_WEBHOOK_PRIVATE_KEYS: webhookKey,
    };

    expect(parseSweeperConfig(env).LOCAL_EVM_PRIVATE_KEY).toBe(operatorKey);
    expect(parseRelayConfig(env).localWebhookPrivateKeys).toEqual([webhookKey]);
  });

  it('gives modules that share a process the same settings for it', () => {
    const env = {
      ...STORES,
      NODE_ENV: 'test',
      PROBE_PORT: '9102',
      ENABLED_NETWORKS: 'eip155:1,eip155:8453',
    };
    const worker = parseWorkerConfig(env);

    expect(worker).toMatchObject({ PROBE_PORT: 9102, enabledNetworks: ['eip155:1', 'eip155:8453'] });
    expect(parseSweeperConfig(env)).toMatchObject(worker);
    expect(parseRelayConfig(env)).toMatchObject(worker);
  });

  it('refuses a probe port that changes with each start in production', () => {
    expect(() =>
      parseWorkerConfig({ ...STORES, NODE_ENV: 'production', PROBE_PORT: '0' }),
    ).toThrow(/PROBE_PORT/);
  });
});
