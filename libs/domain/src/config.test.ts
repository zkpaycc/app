import { describe, expect, it } from 'vitest';
import {
  parseApiConfig,
  parseDailyGasFeeCapsJson,
  parseMonitorConfig,
  parseRelayConfig,
  parseSweeperConfig,
  parseWorkerConfig,
} from './config.js';

const STORES = {
  DATABASE_URL: 'postgres://zkpay:pass@db.internal:5432/zkpay',
  REDIS_URL: 'redis://redis.internal:6379',
};
const NODES = { RPC_CONFIG_PATH: '/config/rpc.json' };
const API_ENV = {
  ...STORES,
  ...NODES,
  NODE_ENV: 'production',
  JWT_SECRET: 'b'.repeat(48),
  IP_HASH_PEPPER: 'c'.repeat(64),
};
const RELAY_ENV = { ...STORES, NODE_ENV: 'production', SIGNER_BACKEND: 'kms' };
const LOCAL_WEBHOOKS = { NODE_ENV: 'development', ALLOW_LOCAL_WEBHOOKS: 'true' };

describe('the configuration of a process', () => {
  it('names the variable that is missing', () => {
    const { DATABASE_URL: _, ...env } = API_ENV;

    expect(() => parseApiConfig(env)).toThrow(/DATABASE_URL/);
  });

  it.each([
    ['REGISTRY_OVERRIDE_PATH', () => parseApiConfig({ ...API_ENV, REGISTRY_OVERRIDE_PATH: '/tmp/a.json' })],
    [
      'SIGNER_BACKEND',
      () => parseSweeperConfig({ ...API_ENV, SIGNER_BACKEND: 'local-dev' }),
    ],
    ['SIGNER_BACKEND', () => parseRelayConfig({ ...RELAY_ENV, SIGNER_BACKEND: 'local-dev' })],
    ['ALLOW_LOCAL_WEBHOOKS', () => parseApiConfig({ ...API_ENV, ALLOW_LOCAL_WEBHOOKS: 'true' })],
    ['ALLOW_LOCAL_WEBHOOKS', () => parseRelayConfig({ ...RELAY_ENV, ALLOW_LOCAL_WEBHOOKS: 'true' })],
  ])('refuses the development setting %s in production', (name, parse) => {
    expect(parse).toThrow(new RegExp(name));
  });

  it.each([
    ['api', parseApiConfig],
    ['monitor', parseMonitorConfig],
    ['sweeper', parseSweeperConfig],
  ])('refuses to run the %s in production without a list of nodes', (_, parse) => {
    const env = { ...API_ENV, SIGNER_BACKEND: 'kms' };

    expect(() => parse(env)).not.toThrow();
    expect(() => parse({ ...env, RPC_CONFIG_PATH: undefined })).toThrow(
      'Config error: RPC_CONFIG_JSON or RPC_CONFIG_PATH must list the nodes in production',
    );
  });

  it.each([
    ['api', () => parseApiConfig(API_ENV), () => parseApiConfig({ ...API_ENV, ...LOCAL_WEBHOOKS })],
    ['relay', () => parseRelayConfig(RELAY_ENV), () => parseRelayConfig({ ...RELAY_ENV, ...LOCAL_WEBHOOKS })],
  ])('lets webhooks of the %s go to this machine only where that is asked for', (_, usual, local) => {
    expect(usual().ALLOW_LOCAL_WEBHOOKS).toBe(false);
    expect(local().ALLOW_LOCAL_WEBHOOKS).toBe(true);
  });

  it('refuses a secret of fewer than 32 bytes for its tokens', () => {
    expect(() => parseApiConfig({ ...API_ENV, JWT_SECRET: 'b'.repeat(31) })).toThrow(/JWT_SECRET/);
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
      signerEvacuateToByFamily: {},
    });

    const mapped = parseSweeperConfig({
      ...STORES,
      NODE_ENV: 'test',
      SIGNER_EVACUATE_TO: '{"eip155":"0x1111111111111111111111111111111111111111","solana":"11111111111111111111111111111112"}',
    });
    expect(mapped.signerEvacuateTo).toBeUndefined();
    expect(mapped.signerEvacuateToByFamily).toEqual({
      eip155: '0x1111111111111111111111111111111111111111',
      solana: '11111111111111111111111111111112',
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

  it('takes a network once that is named twice', () => {
    const env = { ...API_ENV, ISSUANCE_CLOSED_NETWORKS: 'eip155:1, eip155:8453,eip155:1' };

    expect(parseApiConfig(env).issuanceClosedNetworks).toEqual(['eip155:1', 'eip155:8453']);
  });

  it('parses and normalizes SUI_EXCLUDED_REGISTRIES indices and addresses', () => {
    const shortAddr = '0x0abc';
    const fullAddr = `0x${'0abc'.padStart(64, '0')}`;
    const env = {
      ...API_ENV,
      SUI_EXCLUDED_REGISTRIES: `0, 2, sui:testnet:1, sui:mainnet:${shortAddr}, ${shortAddr}, ${fullAddr.toUpperCase()}, 2`,
    };

    expect(parseApiConfig(env).suiExcludedRegistries).toEqual([
      '0',
      '2',
      'sui:testnet:1',
      `sui:mainnet:${fullAddr}`,
      fullAddr,
    ]);
    expect(() =>
      parseApiConfig({ ...API_ENV, SUI_EXCLUDED_REGISTRIES: '-1' }),
    ).toThrow('Config error: SUI_EXCLUDED_REGISTRIES');
    expect(() =>
      parseApiConfig({ ...API_ENV, SUI_EXCLUDED_REGISTRIES: 'not-a-registry' }),
    ).toThrow('Config error: SUI_EXCLUDED_REGISTRIES');
  });

  it('gives modules that share a process the same settings for it', () => {
    const env = {
      ...STORES,
      NODE_ENV: 'test',
      PROBE_PORT: '9102',
      SOLANA_RPC_AUTH: 'x-api-key: key',
    };
    const { providerAuth, ...worker } = parseWorkerConfig(env);

    expect(worker.PROBE_PORT).toBe(9102);
    expect(providerAuth).toEqual({ SOLANA_RPC_AUTH: { 'x-api-key': 'key' } });
    expect(parseSweeperConfig(env)).toMatchObject({ ...worker, providerAuth });
    expect(parseRelayConfig(env)).toMatchObject(worker);
  });

  it.each([
    ['PORT', () => parseApiConfig({ ...API_ENV, PORT: '0' })],
    ['PROBE_PORT', () => parseWorkerConfig({ ...STORES, NODE_ENV: 'production', PROBE_PORT: '0' })],
  ])('refuses a %s that changes with each start in production', (name, parse) => {
    expect(parse).toThrow(`Config error: ${name}`);
  });
});
