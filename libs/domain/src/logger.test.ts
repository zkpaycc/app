import { describe, expect, it } from 'vitest';
import {
  REDACTED_VALUE,
  createLogger,
  parseApiConfig,
  parseDailyGasFeeCapsJson,
  parseRelayConfig,
  parseSweeperConfig,
  parseWorkerConfig,
  redactLogString,
  redactLogValue,
} from './index.js';

describe('@app/domain structured redacted logger (OPS-08, API-14)', () => {
  it('redacts every forbidden secret and PII key recursively without mutating caller input', () => {
    const lines: string[] = [];
    const logger = createLogger('api', {
      sink: (line) => lines.push(line),
      nowFn: () => new Date('2026-12-22T00:00:00Z'),
    });

    const input = {
      request_id: 'req_01KDSYWEJRNZNVM0JSY01JJQXD',
      digest: '3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437',
      headers: {
        authorization: 'Bearer eyJhbGciOiJIUzI1NiJ9.secret-jwt',
        cookie: 'session=secret-cookie-value',
        'x-api-key': 'zk_live_supersecretkey1234567890',
        'x-token': 'provider-key',
        'user-agent': 'zkpay-sdk/2.0',
      },
      webhook_url: 'https://merchant.example.com/internal/hook?token=abc',
      webhook_body: '{"id":"evt_123","data":{"metadata":{"order":"1"}}}',
      metadata: { customer_email: 'alice@example.com', order_id: '42' },
      private_key: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      jwt_secret: 'super-secret-jwt-signing-value',
      nested: [
        {
          secret: 'nested-secret',
          realtime_push_secret: 'rt-secret-val',
          safe_network: 'eip155:8453',
        },
      ],
    };

    logger.info('request_processed', input);

    // Caller object stays untouched
    expect(input.headers.authorization).toContain('secret-jwt');
    expect(lines).toHaveLength(1);

    const rawLine = lines[0] ?? '';
    expect(rawLine).not.toContain('secret-jwt');
    expect(rawLine).not.toContain('secret-cookie-value');
    expect(rawLine).not.toContain('zk_live_supersecretkey1234567890');
    expect(rawLine).not.toContain('merchant.example.com');
    expect(rawLine).not.toContain('alice@example.com');
    expect(rawLine).not.toContain('ac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80');
    expect(rawLine).not.toContain('super-secret-jwt-signing-value');
    expect(rawLine).not.toContain('nested-secret');
    expect(rawLine).not.toContain('rt-secret-val');

    const parsed = JSON.parse(rawLine) as {
      severity: string;
      service: string;
      request_id: string;
      headers: Record<string, string>;
      webhook_url: string;
      webhook_body: string;
      metadata: string;
      private_key: string;
      jwt_secret: string;
      nested: Array<Record<string, string>>;
    };

    expect(parsed.severity).toBe('INFO');
    expect(parsed.service).toBe('api');
    expect(parsed.request_id).toBe('req_01KDSYWEJRNZNVM0JSY01JJQXD');
    expect(parsed.headers['authorization']).toBe(REDACTED_VALUE);
    expect(parsed.headers['cookie']).toBe(REDACTED_VALUE);
    expect(parsed.headers['x-api-key']).toBe(REDACTED_VALUE);
    expect(parsed.headers['x-token']).toBe(REDACTED_VALUE);
    expect(parsed.headers['user-agent']).toBe('zkpay-sdk/2.0');
    expect(parsed.webhook_url).toBe(REDACTED_VALUE);
    expect(parsed.webhook_body).toBe(REDACTED_VALUE);
    expect(parsed.metadata).toBe(REDACTED_VALUE);
    expect(parsed.private_key).toBe(REDACTED_VALUE);
    expect(parsed.jwt_secret).toBe(REDACTED_VALUE);
    expect(parsed.nested[0]?.['secret']).toBe(REDACTED_VALUE);
    expect(parsed.nested[0]?.['realtime_push_secret']).toBe(REDACTED_VALUE);
    expect(parsed.nested[0]?.['safe_network']).toBe('eip155:8453');
  });

  it('redacts inline Bearer tokens, API keys, URL credentials, Error messages, and circular refs', () => {
    const cleaned = redactLogString(
      'Failed calling postgresql://zkpay:topsecret@10.0.0.5:5432/zkpay with Bearer abcdef123456 and key zk_test_secretvalue987654 and rediss://default:valkeytok@10.0.0.6:6379',
    );
    expect(cleaned).not.toContain('topsecret');
    expect(cleaned).not.toContain('abcdef123456');
    expect(cleaned).not.toContain('zk_test_secretvalue987654');
    expect(cleaned).not.toContain('valkeytok');
    expect(cleaned).toContain(`postgresql://${REDACTED_VALUE}@10.0.0.5:5432/zkpay`);
    expect(cleaned).toContain(`rediss://${REDACTED_VALUE}@10.0.0.6:6379`);
    expect(cleaned).toContain(`Bearer ${REDACTED_VALUE}`);

    const circular: Record<string, unknown> = { ok: true };
    circular['self'] = circular;
    const redactedCircular = redactLogValue(circular) as Record<string, unknown>;
    expect(redactedCircular['self']).toBe('[CIRCULAR]');

    const errOut = redactLogValue(
      new Error('Auth failed for Bearer secret_token_xyz'),
    ) as Record<string, unknown>;
    expect(errOut['message']).toBe(`Auth failed for Bearer ${REDACTED_VALUE}`);
  });
});

describe('@app/domain pre-staging config parsing (OPS-02, OPS-07, SWP-03, WH-03)', () => {
  const base = {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://zkpay:pass@127.0.0.1:5432/zkpay',
    REDIS_URL: 'redis://127.0.0.1:6379',
  };

  it('parses NETWORK_ENV, STAGING_TESTNET_ONLY, RPC_CONFIG_JSON, and REDIS_TLS_CA_CERT', () => {
    const api = parseApiConfig({
      ...base,
      JWT_SECRET: 's'.repeat(40),
      IP_HASH_PEPPER: 'a'.repeat(64),
      NETWORK_ENV: 'testnet',
      RPC_CONFIG_JSON: '{"networks":{}}',
      REDIS_TLS_CA_CERT: '   ',
    });
    expect(api.testnetOnly).toBe(true);
    expect(api.RPC_CONFIG_JSON).toBe('{"networks":{}}');
    expect(api.REDIS_TLS_CA_CERT).toBeUndefined();
  });

  it('parses SWEEPER_DAILY_GAS_FEE_CAPS_JSON and SIGNER_EVACUATE_TO strictly', () => {
    const swp = parseSweeperConfig({
      ...base,
      SWEEPER_DAILY_GAS_FEE_CAPS_JSON: '{"eip155:84532":"50000000000000000"}',
      SIGNER_EVACUATE_TO: '0x1111111111111111111111111111111111111111',
    });
    expect(swp.dailyGasFeeCaps['eip155:84532']).toBe(50_000_000_000_000_000n);
    expect(swp.signerEvacuateTo).toBe('0x1111111111111111111111111111111111111111');
    expect(() => parseDailyGasFeeCapsJson('{"eip155:1":"-10"}')).toThrow(/non-negative integer/);
  });

  it('parses multi-key KMS_WEBHOOK_KEY_NAMES without repeating the primary key', () => {
    const relay = parseRelayConfig({
      ...base,
      SIGNER_BACKEND: 'kms',
      KMS_WEBHOOK_KEY_NAME: 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/2',
      KMS_WEBHOOK_KEY_NAMES:
        'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/2,projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
    });
    expect(relay.kmsWebhookKeyNames).toEqual([
      'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/2',
      'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1',
    ]);
  });

  it('keeps the sweeper operator key out of webhook signing when both modules read one environment', () => {
    const operatorKey = `0x${'1'.repeat(64)}`;
    const webhookKey = `0x${'2'.repeat(64)}`;
    const shared = {
      ...base,
      SIGNER_BACKEND: 'local-dev',
      PROBE_PORT: '9102',
      LOCAL_EVM_PRIVATE_KEY: operatorKey,
      LOCAL_WEBHOOK_PRIVATE_KEYS: webhookKey,
    };

    expect(parseSweeperConfig(shared).LOCAL_EVM_PRIVATE_KEY).toBe(operatorKey);
    expect(parseRelayConfig(shared).localWebhookPrivateKeys).toEqual([webhookKey]);
  });

  it('parses the same worker settings from one environment for every module', () => {
    const shared = { ...base, PROBE_PORT: '9102', ENABLED_NETWORKS: 'eip155:1,eip155:8453' };
    const worker = parseWorkerConfig(shared);

    expect(worker).toMatchObject({ PROBE_PORT: 9102, enabledNetworks: ['eip155:1', 'eip155:8453'] });
    expect(parseSweeperConfig(shared)).toMatchObject(worker);
    expect(parseRelayConfig(shared)).toMatchObject(worker);
  });

  it('refuses an ephemeral probe port in production', () => {
    expect(() =>
      parseWorkerConfig({ ...base, NODE_ENV: 'production', PROBE_PORT: '0' }),
    ).toThrow(/PROBE_PORT/);
  });
});
