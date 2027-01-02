import { DEFAULT_ENDPOINTS } from '@zkpay/registry';
import { z } from 'zod';
import { parseProviderAuth, type AuthHeaders } from './provider-auth.js';
import { assertNoPublicSecret } from './secrets-guard.js';

type Environment = Readonly<Record<string, string | undefined>>;

const OptionalNonEmptyString = z
  .string()
  .optional()
  .transform((v) => {
    if (v === undefined) return undefined;
    const trimmed = v.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  });

const AnyEnvSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
});

const DatabaseEnvSchema = AnyEnvSchema.extend({
  DATABASE_URL: z.string().trim().min(1, 'DATABASE_URL is required'),
});

const ReadinessEnvSchema = AnyEnvSchema.extend({
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  REDIS_TLS_CA_CERT: OptionalNonEmptyString,
  IMAGE_TAG: z.string().min(1).default('dev-local'),
});

const BaseEnvSchema = DatabaseEnvSchema.extend({
  ...ReadinessEnvSchema.shape,
  REGISTRY_OVERRIDE_PATH: z.string().min(1).optional(),
  RPC_CONFIG_PATH: z.string().min(1).optional(),
  RPC_CONFIG_JSON: OptionalNonEmptyString,
});

const LocalWebhooksSchema = z
  .enum(['true', 'false'])
  .default('false')
  .transform((v) => v === 'true');

const ApiEnvSchema = BaseEnvSchema.extend({
  PORT: z.coerce.number().int().min(0).max(65535).default(3000),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 bytes'),
  JWT_ISSUER: z.url('JWT_ISSUER must be a valid URL').default(DEFAULT_ENDPOINTS.api),
  JWT_TTL_SECONDS: z.coerce.number().int().min(60).max(86400).default(43200),
  IP_HASH_PEPPER: z
    .string()
    .regex(/^(?:[0-9a-f]{2}){32,}$/i, 'IP_HASH_PEPPER must be at least 32 random bytes in hex'),
  PAY_ORIGIN: z.url('PAY_ORIGIN must be a valid URL').default(DEFAULT_ENDPOINTS.pay),
  CORS_ORIGINS: z.string().default(`${DEFAULT_ENDPOINTS.pay},${DEFAULT_ENDPOINTS.dashboard}`),
  ISSUANCE_CLOSED_NETWORKS: z.string().default(''),
  SUI_EXCLUDED_REGISTRIES: z.string().default(''),
  ALLOW_LOCAL_WEBHOOKS: LocalWebhooksSchema,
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
  SWEEPER_POLL_MS: z.coerce.number().int().min(500).max(3_600_000).default(300_000),
  SWEEPER_BATCH_SIZE: z.coerce.number().int().min(1).max(50).default(20),
  SWEEPER_BATCH_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(5),
});

const RelayEnvSchema = WorkerEnvSchema.extend({
  SIGNER_BACKEND: z.enum(['kms', 'local-dev']).default('local-dev'),
  LOCAL_WEBHOOK_PRIVATE_KEYS: z.string().default(''),
  KMS_WEBHOOK_KEY_NAMES: z.string().default(''),
  RELAY_SIGNATURES_PER_SECOND: z.coerce.number().int().min(2).max(1000).default(30),
  RELAY_POLL_MS: z.coerce.number().int().min(100).max(10000).default(1000),
  RELAY_MAX_ATTEMPTS: z.coerce.number().int().min(1).max(50).default(20),
  RELAY_HTTP_TIMEOUT_MS: z.coerce.number().int().min(1000).max(10000).default(5000),
  ALLOW_LOCAL_WEBHOOKS: LocalWebhooksSchema,
  PAY_ORIGIN: z.url('PAY_ORIGIN must be a valid URL').default(DEFAULT_ENDPOINTS.pay),
  REALTIME_PUSH_URL: z.url().optional(),
  REALTIME_PUSH_AUTH_MODE: z.enum(['gcp_oidc', 'none']).default('none'),
});

interface ProviderKeys {
  readonly providerAuth: Readonly<Record<string, AuthHeaders>>;
}

export type DatabaseConfig = z.infer<typeof DatabaseEnvSchema>;
export type ReadinessConfig = z.infer<typeof ReadinessEnvSchema>;
export type ApiConfig = z.infer<typeof ApiEnvSchema> & ProviderKeys & {
  readonly issuanceClosedNetworks: readonly string[];
  readonly suiExcludedRegistries: readonly string[];
  readonly corsOrigins: readonly string[];
};
export type WorkerConfig = z.infer<typeof WorkerEnvSchema> & ProviderKeys;
export type MonitorConfig = z.infer<typeof MonitorEnvSchema> & ProviderKeys;
export type SweeperConfig = z.infer<typeof SweeperEnvSchema> & ProviderKeys & {
  readonly dailyGasFeeCaps: Readonly<Record<string, bigint>>;
  readonly signerEvacuateTo: string | undefined;
  readonly signerEvacuateToByFamily: Readonly<Record<string, string>>;
};
export type RelayConfig = z.infer<typeof RelayEnvSchema> & {
  readonly kmsWebhookKeyNames: readonly string[];
  readonly localWebhookPrivateKeys: readonly string[];
};

function parseUniqueCsv(value: string): string[] {
  const values = value.split(',').map((entry) => entry.trim());
  return [...new Set(values)].filter((entry) => entry !== '');
}

const NON_NEGATIVE_INT = /^(?:0|[1-9][0-9]*)$/;
const SUI_HEX_ADDRESS = /^0x[0-9a-f]{1,64}$/i;
const SUI_SCOPED_ENTRY = /^(sui:[a-z0-9-]+):(.+)$/;

function normalizeSuiExcludedEntry(entry: string): string {
  const scoped = SUI_SCOPED_ENTRY.exec(entry);
  const scopePrefix = scoped?.[1];
  const target = scoped?.[2] ?? entry;
  let normalizedTarget: string;
  if (NON_NEGATIVE_INT.test(target)) {
    normalizedTarget = target;
  } else if (SUI_HEX_ADDRESS.test(target)) {
    normalizedTarget = `0x${target.slice(2).toLowerCase().padStart(64, '0')}`;
  } else {
    throw new Error(
      `Config error: SUI_EXCLUDED_REGISTRIES entry "${entry}" must be a non-negative integer index or a Sui address (optionally prefixed with sui:<network>:)`,
    );
  }
  return scopePrefix === undefined ? normalizedTarget : `${scopePrefix}:${normalizedTarget}`;
}

function parseSuiExcludedRegistries(value: string): string[] {
  return [...new Set(parseUniqueCsv(value).map(normalizeSuiExcludedEntry))];
}

function parseSignerEvacuateTo(raw: string | undefined): {
  readonly single: string | undefined;
  readonly byFamily: Readonly<Record<string, string>>;
} {
  if (raw === undefined) return { single: undefined, byFamily: {} };
  if (raw.startsWith('{')) {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error('Config error: SIGNER_EVACUATE_TO JSON must be an object mapping family to address');
    }
    const out: Record<string, string> = {};
    for (const [family, addr] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof addr !== 'string' || addr.trim() === '') {
        throw new Error(`Config error: SIGNER_EVACUATE_TO["${family}"] must be a non-empty address string`);
      }
      out[family] = addr.trim();
    }
    return { single: undefined, byFamily: out };
  }
  return { single: raw, byFamily: {} };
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

function parseEnv<Settings extends z.infer<typeof AnyEnvSchema>>(
  schema: z.ZodType<Settings>,
  env: Environment,
): Settings {
  const parsed = schema.parse(env);
  if (parsed.NODE_ENV !== 'production') return parsed;
  assertNoPublicSecret(env);
  if (env['REGISTRY_OVERRIDE_PATH'] !== undefined) {
    throw new Error('Config error: REGISTRY_OVERRIDE_PATH is forbidden in production');
  }
  return parsed;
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

function assertListOfNodesInProduction(parsed: {
  readonly NODE_ENV: string;
  readonly RPC_CONFIG_JSON?: string | undefined;
  readonly RPC_CONFIG_PATH?: string | undefined;
}): void {
  const list = parsed.RPC_CONFIG_JSON ?? parsed.RPC_CONFIG_PATH;
  if (parsed.NODE_ENV === 'production' && list === undefined) {
    throw new Error(
      'Config error: RPC_CONFIG_JSON or RPC_CONFIG_PATH must list the nodes in production',
    );
  }
}

function assertPublicWebhooksInProduction(parsed: {
  readonly NODE_ENV: string;
  readonly ALLOW_LOCAL_WEBHOOKS: boolean;
}): void {
  if (parsed.NODE_ENV === 'production' && parsed.ALLOW_LOCAL_WEBHOOKS) {
    throw new Error('Config error: ALLOW_LOCAL_WEBHOOKS is forbidden in production');
  }
}

export function parseDatabaseConfig(env: Environment): DatabaseConfig {
  return parseEnv(DatabaseEnvSchema, env);
}

export function parseReadinessConfig(env: Environment): ReadinessConfig {
  return parseEnv(ReadinessEnvSchema, env);
}

export function parseApiConfig(env: Environment): ApiConfig {
  const parsed = parseEnv(ApiEnvSchema, env);
  if (parsed.NODE_ENV === 'production' && parsed.PORT === 0) {
    throw new Error('Config error: PORT must be >= 1 in production');
  }
  assertListOfNodesInProduction(parsed);
  assertPublicWebhooksInProduction(parsed);
  return {
    ...parsed,
    providerAuth: parseProviderAuth(env),
    issuanceClosedNetworks: parseUniqueCsv(parsed.ISSUANCE_CLOSED_NETWORKS),
    suiExcludedRegistries: parseSuiExcludedRegistries(parsed.SUI_EXCLUDED_REGISTRIES),
    corsOrigins: parseUniqueCsv(parsed.CORS_ORIGINS),
  };
}

export function parseWorkerConfig(env: Environment): WorkerConfig {
  const parsed = parseEnv(WorkerEnvSchema, env);
  assertFixedProbePortInProduction(parsed);
  return { ...parsed, providerAuth: parseProviderAuth(env) };
}

export function parseMonitorConfig(env: Environment): MonitorConfig {
  const parsed = parseEnv(MonitorEnvSchema, env);
  assertListOfNodesInProduction(parsed);
  assertFixedProbePortInProduction(parsed);
  return { ...parsed, providerAuth: parseProviderAuth(env) };
}

export function parseSweeperConfig(env: Environment): SweeperConfig {
  const parsed = parseEnv(SweeperEnvSchema, env);
  assertListOfNodesInProduction(parsed);
  assertKmsSignerInProduction(parsed);
  assertFixedProbePortInProduction(parsed);
  const evacuate = parseSignerEvacuateTo(parsed.SIGNER_EVACUATE_TO);
  return {
    ...parsed,
    providerAuth: parseProviderAuth(env),
    dailyGasFeeCaps: parseDailyGasFeeCapsJson(parsed.SWEEPER_DAILY_GAS_FEE_CAPS_JSON),
    signerEvacuateTo: evacuate.single,
    signerEvacuateToByFamily: evacuate.byFamily,
  };
}

export function parseRelayConfig(env: Environment): RelayConfig {
  const parsed = parseEnv(RelayEnvSchema, env);
  assertKmsSignerInProduction(parsed);
  assertPublicWebhooksInProduction(parsed);
  assertFixedProbePortInProduction(parsed);
  return {
    ...parsed,
    kmsWebhookKeyNames: parseUniqueCsv(parsed.KMS_WEBHOOK_KEY_NAMES),
    localWebhookPrivateKeys: parseUniqueCsv(parsed.LOCAL_WEBHOOK_PRIVATE_KEYS),
  };
}
