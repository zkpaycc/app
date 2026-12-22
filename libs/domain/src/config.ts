import { z } from 'zod';
import { assertSafeSecret } from './secrets-guard.js';

export type ProcessRole = 'api' | 'monitor' | 'sweeper' | 'relay' | 'migrate' | 'check-readiness';

export const PROCESS_ROLES: readonly ProcessRole[] = [
  'api',
  'monitor',
  'sweeper',
  'relay',
  'migrate',
  'check-readiness',
] as const;

export function isProcessRole(value: string | undefined): value is ProcessRole {
  return (
    value === 'api' ||
    value === 'monitor' ||
    value === 'sweeper' ||
    value === 'relay' ||
    value === 'migrate' ||
    value === 'check-readiness'
  );
}

const OptionalNonEmptyString = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const BaseEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  NETWORK_ENV: z.enum(['mainnet', 'testnet', 'all']).optional(),
  STAGING_TESTNET_ONLY: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  REDIS_TLS_CA_CERT: OptionalNonEmptyString,
  REGISTRY_OVERRIDE_PATH: z.string().min(1).optional(),
  RPC_CONFIG_PATH: z.string().min(1).optional(),
  RPC_CONFIG_JSON: OptionalNonEmptyString,
  ENABLED_NETWORKS: z.string().default(''),
  IMAGE_DIGEST: z.string().min(1).default('dev-local'),
});

const ApiEnvSchema = BaseEnvSchema.extend({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 bytes'),
  JWT_ISSUER: z.url('JWT_ISSUER must be a valid URL').default('https://api.zkpay.cc'),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(43200),
  IP_HASH_PEPPER: z
    .string()
    .regex(/^[0-9a-fA-F]{64,}$/, 'IP_HASH_PEPPER must be at least 32 random bytes in hex'),
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(20).default(1),
  PAY_ORIGIN: z.url('PAY_ORIGIN must be a valid URL').default('https://pay.zkpay.cc'),
  CORS_ORIGINS: z.string().default('https://pay.zkpay.cc,https://app.zkpay.cc'),
  ISSUANCE_CLOSED_NETWORKS: z.string().default(''),
  REQUIRE_PINNED_DESTINATION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RISK_API_URL: z.url().optional(),
  REALTIME_WS_URL: z.url().optional(),
});

const WorkerEnvSchema = BaseEnvSchema.extend({
  PROBE_PORT: z.coerce.number().int().min(0).max(65535).default(9100),
});

const MonitorEnvSchema = WorkerEnvSchema.extend({
  WATCH_IDS_PATH: OptionalNonEmptyString,
});

const SweeperEnvSchema = WorkerEnvSchema.extend({
  SIGNER_BACKEND: z.enum(['kms', 'local-dev']).default('local-dev'),
  LOCAL_EVM_PRIVATE_KEY: z.string().optional(),
  LOCAL_SOLANA_KEYPAIR_JSON: z.string().optional(),
  LOCAL_SUI_PRIVATE_KEY: z.string().optional(),
  KMS_EVM_KEY_NAME: z.string().optional(),
  KMS_SOLANA_KEY_NAME: z.string().optional(),
  KMS_SUI_KEY_NAME: z.string().optional(),
  SWEEPER_DAILY_GAS_FEE_CAPS_JSON: OptionalNonEmptyString,
  SIGNER_EVACUATE_TO: OptionalNonEmptyString,
  SWEEPER_MARGIN: z.coerce.number().min(1.0).max(10.0).default(1.5),
  SWEEPER_POLL_MS: z.coerce.number().int().min(500).max(60000).default(5000),
});

const RelayEnvSchema = WorkerEnvSchema.extend({
  SIGNER_BACKEND: z.enum(['kms', 'local-dev']).default('local-dev'),
  LOCAL_EVM_PRIVATE_KEY: z.string().optional(),
  LOCAL_EVM_PRIVATE_KEYS: z.string().optional(),
  KMS_WEBHOOK_KEY_NAME: z.string().optional(),
  KMS_WEBHOOK_KEY_NAMES: z.string().optional(),
  WEBHOOK_EGRESS_PROXY_URL: z.url().optional(),
  RELAY_MAX_CONCURRENCY: z.coerce.number().int().min(1).max(256).default(64),
  RELAY_POLL_MS: z.coerce.number().int().min(100).max(10000).default(1000),
  RELAY_ALLOW_HTTP_LOCALHOST: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  REALTIME_PUSH_URL: z.url().optional(),
  REALTIME_PUSH_AUTH_MODE: z.enum(['gcp_oidc', 'none']).default('none'),
  REALTIME_PUSH_AUDIENCE: z.url().optional(),
});

export type ApiConfig = z.infer<typeof ApiEnvSchema> & {
  readonly enabledNetworks: readonly string[];
  readonly issuanceClosedNetworks: readonly string[];
  readonly corsOrigins: readonly string[];
  readonly testnetOnly: boolean;
};
export type MonitorConfig = z.infer<typeof MonitorEnvSchema> & {
  readonly enabledNetworks: readonly string[];
  readonly testnetOnly: boolean;
};
export type SweeperConfig = z.infer<typeof SweeperEnvSchema> & {
  readonly enabledNetworks: readonly string[];
  readonly testnetOnly: boolean;
  readonly dailyGasFeeCaps: Readonly<Record<string, bigint>>;
  readonly signerEvacuateTo: string | undefined;
};
export type RelayConfig = z.infer<typeof RelayEnvSchema> & {
  readonly enabledNetworks: readonly string[];
  readonly testnetOnly: boolean;
  readonly kmsWebhookKeyNames: readonly string[];
  readonly localEvmPrivateKeys: readonly string[];
};

function parseCsv(value: string): string[] {
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function uniqueOrdered(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    if (!seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  return out;
}

export function parseDailyGasFeeCapsJson(
  rawJson: string | undefined,
): Readonly<Record<string, bigint>> {
  if (rawJson === undefined || rawJson.trim().length === 0) {
    return {};
  }
  const parsed: unknown = JSON.parse(rawJson);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Config error: SWEEPER_DAILY_GAS_FEE_CAPS_JSON must be a JSON object');
  }
  const out: Record<string, bigint> = {};
  for (const [network, rawVal] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof rawVal !== 'string' || !/^[0-9]+$/.test(rawVal)) {
      throw new Error(
        `Config error: SWEEPER_DAILY_GAS_FEE_CAPS_JSON["${network}"] must be a non-negative integer string`,
      );
    }
    out[network] = BigInt(rawVal);
  }
  return out;
}

function assertProductionGuards(
  nodeEnv: string,
  registryOverridePath: string | undefined,
  secrets: readonly { readonly name: string; readonly value: string | undefined; readonly minBytes: number }[],
  extraBadHashes?: ReadonlySet<string>,
): void {
  if (nodeEnv === 'production' && registryOverridePath !== undefined) {
    throw new Error('Config error: REGISTRY_OVERRIDE_PATH is forbidden when NODE_ENV=production');
  }
  for (const s of secrets) {
    if (s.value !== undefined) {
      assertSafeSecret(s.name, s.value, {
        nodeEnv,
        minBytes: s.minBytes,
        ...(extraBadHashes !== undefined ? { extraBadHashes } : {}),
      });
    }
  }
}

export function parseApiConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extraBadHashes?: ReadonlySet<string>,
): ApiConfig {
  const parsed = ApiEnvSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && parsed.PORT === 0) {
    throw new Error('Config error: PORT must be >= 1 in production');
  }
  assertProductionGuards(
    parsed.NODE_ENV,
    parsed.REGISTRY_OVERRIDE_PATH,
    [
      { name: 'JWT_SECRET', value: parsed.JWT_SECRET, minBytes: 32 },
      { name: 'IP_HASH_PEPPER', value: parsed.IP_HASH_PEPPER, minBytes: 64 },
    ],
    extraBadHashes,
  );
  return {
    ...parsed,
    enabledNetworks: parseCsv(parsed.ENABLED_NETWORKS),
    issuanceClosedNetworks: parseCsv(parsed.ISSUANCE_CLOSED_NETWORKS),
    corsOrigins: parseCsv(parsed.CORS_ORIGINS),
    testnetOnly: parsed.NETWORK_ENV === 'testnet' || parsed.STAGING_TESTNET_ONLY,
  };
}

export function parseMonitorConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MonitorConfig {
  const parsed = MonitorEnvSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && parsed.PROBE_PORT === 0) {
    throw new Error('Config error: PROBE_PORT must be >= 1 in production');
  }
  assertProductionGuards(parsed.NODE_ENV, parsed.REGISTRY_OVERRIDE_PATH, []);
  return {
    ...parsed,
    enabledNetworks: parseCsv(parsed.ENABLED_NETWORKS),
    testnetOnly: parsed.NETWORK_ENV === 'testnet' || parsed.STAGING_TESTNET_ONLY,
  };
}

export function parseSweeperConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extraBadHashes?: ReadonlySet<string>,
): SweeperConfig {
  const parsed = SweeperEnvSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && parsed.SIGNER_BACKEND !== 'kms') {
    throw new Error('Config error: SIGNER_BACKEND must be "kms" in production');
  }
  if (parsed.NODE_ENV === 'production' && parsed.PROBE_PORT === 0) {
    throw new Error('Config error: PROBE_PORT must be >= 1 in production');
  }
  assertProductionGuards(
    parsed.NODE_ENV,
    parsed.REGISTRY_OVERRIDE_PATH,
    [{ name: 'LOCAL_EVM_PRIVATE_KEY', value: parsed.LOCAL_EVM_PRIVATE_KEY, minBytes: 64 }],
    extraBadHashes,
  );
  return {
    ...parsed,
    enabledNetworks: parseCsv(parsed.ENABLED_NETWORKS),
    testnetOnly: parsed.NETWORK_ENV === 'testnet' || parsed.STAGING_TESTNET_ONLY,
    dailyGasFeeCaps: parseDailyGasFeeCapsJson(parsed.SWEEPER_DAILY_GAS_FEE_CAPS_JSON),
    signerEvacuateTo: parsed.SIGNER_EVACUATE_TO,
  };
}

export function parseRelayConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extraBadHashes?: ReadonlySet<string>,
): RelayConfig {
  const parsed = RelayEnvSchema.parse(env);
  if (parsed.NODE_ENV === 'production' && parsed.SIGNER_BACKEND !== 'kms') {
    throw new Error('Config error: SIGNER_BACKEND must be "kms" in production');
  }
  if (parsed.NODE_ENV === 'production' && parsed.RELAY_ALLOW_HTTP_LOCALHOST) {
    throw new Error('Config error: RELAY_ALLOW_HTTP_LOCALHOST is forbidden in production');
  }
  if (parsed.NODE_ENV === 'production' && parsed.PROBE_PORT === 0) {
    throw new Error('Config error: PROBE_PORT must be >= 1 in production');
  }
  const localKeys = uniqueOrdered([
    ...(parsed.LOCAL_EVM_PRIVATE_KEYS !== undefined ? parseCsv(parsed.LOCAL_EVM_PRIVATE_KEYS) : []),
    ...(parsed.LOCAL_EVM_PRIVATE_KEY !== undefined && parsed.LOCAL_EVM_PRIVATE_KEY.trim().length > 0
      ? [parsed.LOCAL_EVM_PRIVATE_KEY.trim()]
      : []),
  ]);
  assertProductionGuards(
    parsed.NODE_ENV,
    parsed.REGISTRY_OVERRIDE_PATH,
    localKeys.map((value, idx) => ({
      name: idx === 0 ? 'LOCAL_EVM_PRIVATE_KEY' : `LOCAL_EVM_PRIVATE_KEYS[${String(idx)}]`,
      value,
      minBytes: 64,
    })),
    extraBadHashes,
  );
  const kmsKeys = uniqueOrdered([
    ...(parsed.KMS_WEBHOOK_KEY_NAMES !== undefined ? parseCsv(parsed.KMS_WEBHOOK_KEY_NAMES) : []),
    ...(parsed.KMS_WEBHOOK_KEY_NAME !== undefined && parsed.KMS_WEBHOOK_KEY_NAME.trim().length > 0
      ? [parsed.KMS_WEBHOOK_KEY_NAME.trim()]
      : []),
  ]);
  return {
    ...parsed,
    enabledNetworks: parseCsv(parsed.ENABLED_NETWORKS),
    testnetOnly: parsed.NETWORK_ENV === 'testnet' || parsed.STAGING_TESTNET_ONLY,
    kmsWebhookKeyNames: kmsKeys,
    localEvmPrivateKeys: localKeys,
  };
}
