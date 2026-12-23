import { z } from 'zod';
import { parseProviderAuth, type AuthHeaders } from './provider-auth.js';
import { assertSafeSecret } from './secrets-guard.js';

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
  PAY_ORIGIN: z.url('PAY_ORIGIN must be a valid URL').default('https://pay.zkpay.cc'),
  CORS_ORIGINS: z.string().default('https://pay.zkpay.cc,https://app.zkpay.cc'),
  ISSUANCE_CLOSED_NETWORKS: z.string().default(''),
  REQUIRE_PINNED_DESTINATION: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  RISK_API_URL: z.url().optional(),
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
  LOCAL_WEBHOOK_PRIVATE_KEYS: z.string().default(''),
  KMS_WEBHOOK_KEY_NAME: z.string().optional(),
  KMS_WEBHOOK_KEY_NAMES: z.string().optional(),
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

interface NetworkScope {
  readonly enabledNetworks: readonly string[];
  /** Request headers per provider auth variable, for example `SOLANA_RPC_AUTH`. */
  readonly providerAuth: Readonly<Record<string, AuthHeaders>>;
  readonly testnetOnly: boolean;
}

export type ApiConfig = z.infer<typeof ApiEnvSchema> & NetworkScope & {
  readonly issuanceClosedNetworks: readonly string[];
  readonly corsOrigins: readonly string[];
};
export type WorkerConfig = z.infer<typeof WorkerEnvSchema> & NetworkScope;
export type MonitorConfig = z.infer<typeof MonitorEnvSchema> & NetworkScope;
export type SweeperConfig = z.infer<typeof SweeperEnvSchema> & NetworkScope & {
  readonly dailyGasFeeCaps: Readonly<Record<string, bigint>>;
  readonly signerEvacuateTo: string | undefined;
};
export type RelayConfig = z.infer<typeof RelayEnvSchema> & NetworkScope & {
  readonly kmsWebhookKeyNames: readonly string[];
  readonly localWebhookPrivateKeys: readonly string[];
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

function parseNetworkScope(
  parsed: z.infer<typeof BaseEnvSchema>,
  env: Readonly<Record<string, string | undefined>>,
): NetworkScope {
  return {
    providerAuth: parseProviderAuth(env),
    enabledNetworks: parseCsv(parsed.ENABLED_NETWORKS),
    testnetOnly: parsed.NETWORK_ENV === 'testnet' || parsed.STAGING_TESTNET_ONLY,
  };
}

function assertFixedProbePortInProduction(parsed: z.infer<typeof WorkerEnvSchema>): void {
  if (parsed.NODE_ENV === 'production' && parsed.PROBE_PORT === 0) {
    throw new Error('Config error: PROBE_PORT must be >= 1 in production');
  }
}

function assertKmsSignerInProduction(parsed: {
  readonly NODE_ENV: string;
  readonly SIGNER_BACKEND: 'kms' | 'local-dev';
}): void {
  if (parsed.NODE_ENV === 'production' && parsed.SIGNER_BACKEND !== 'kms') {
    throw new Error('Config error: SIGNER_BACKEND must be "kms" in production');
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
    ...parseNetworkScope(parsed, env),
    issuanceClosedNetworks: parseCsv(parsed.ISSUANCE_CLOSED_NETWORKS),
    corsOrigins: parseCsv(parsed.CORS_ORIGINS),
  };
}

export function parseWorkerConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): WorkerConfig {
  const parsed = WorkerEnvSchema.parse(env);
  assertFixedProbePortInProduction(parsed);
  assertProductionGuards(parsed.NODE_ENV, parsed.REGISTRY_OVERRIDE_PATH, []);
  return { ...parsed, ...parseNetworkScope(parsed, env) };
}

export function parseMonitorConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
): MonitorConfig {
  const parsed = MonitorEnvSchema.parse(env);
  assertFixedProbePortInProduction(parsed);
  assertProductionGuards(parsed.NODE_ENV, parsed.REGISTRY_OVERRIDE_PATH, []);
  return {
    ...parsed,
    ...parseNetworkScope(parsed, env),
  };
}

export function parseSweeperConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extraBadHashes?: ReadonlySet<string>,
): SweeperConfig {
  const parsed = SweeperEnvSchema.parse(env);
  assertKmsSignerInProduction(parsed);
  assertFixedProbePortInProduction(parsed);
  assertProductionGuards(
    parsed.NODE_ENV,
    parsed.REGISTRY_OVERRIDE_PATH,
    [{ name: 'LOCAL_EVM_PRIVATE_KEY', value: parsed.LOCAL_EVM_PRIVATE_KEY, minBytes: 64 }],
    extraBadHashes,
  );
  return {
    ...parsed,
    ...parseNetworkScope(parsed, env),
    dailyGasFeeCaps: parseDailyGasFeeCapsJson(parsed.SWEEPER_DAILY_GAS_FEE_CAPS_JSON),
    signerEvacuateTo: parsed.SIGNER_EVACUATE_TO,
  };
}

export function parseRelayConfig(
  env: Readonly<Record<string, string | undefined>> = process.env,
  extraBadHashes?: ReadonlySet<string>,
): RelayConfig {
  const parsed = RelayEnvSchema.parse(env);
  assertKmsSignerInProduction(parsed);
  if (parsed.NODE_ENV === 'production' && parsed.RELAY_ALLOW_HTTP_LOCALHOST) {
    throw new Error('Config error: RELAY_ALLOW_HTTP_LOCALHOST is forbidden in production');
  }
  assertFixedProbePortInProduction(parsed);
  const localKeys = uniqueOrdered(parseCsv(parsed.LOCAL_WEBHOOK_PRIVATE_KEYS));
  assertProductionGuards(
    parsed.NODE_ENV,
    parsed.REGISTRY_OVERRIDE_PATH,
    localKeys.map((value, idx) => ({
      name: `LOCAL_WEBHOOK_PRIVATE_KEYS[${String(idx)}]`,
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
    ...parseNetworkScope(parsed, env),
    kmsWebhookKeyNames: kmsKeys,
    localWebhookPrivateKeys: localKeys,
  };
}
