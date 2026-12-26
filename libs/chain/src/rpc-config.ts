import { readFileSync } from 'node:fs';
import { PROVIDER_AUTH_VARIABLE, type AuthHeaders, type WorkerConfig } from '@app/domain';
import { getSnapshot } from '@zkpay/registry';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import { z } from 'zod';
import { CHAIN_FAMILIES, type ChainFamilyDriver } from './families/index.js';

const ProviderTransportSchema = z.enum(['json-rpc', 'grpc', 'graphql', 'rest']);

/** An adapter may read flags of its own that are not listed here. */
const ProviderCapabilitiesSchema = z
  .object({
    trace: z.boolean().default(false),
    blockReceipts: z.boolean().optional(),
    maxBatchSize: z.number().int().positive().optional(),
    rateLimitRps: z.number().positive().optional(),
  })
  .loose();

const ProviderEntrySchema = z.object({
  name: z.string().min(1),
  url: z.url(),
  /** A provider without one is asked over every transport, but never for a stream. */
  transport: ProviderTransportSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Environment variable with the key as `<header>: <key>`, so the key stays out of this file. */
  auth: z.string().regex(PROVIDER_AUTH_VARIABLE).optional(),
  capabilities: ProviderCapabilitiesSchema.prefault({}),
});

const NetworkProvidersSchema = z
  .array(ProviderEntrySchema)
  .min(1)
  .refine((providers) => new Set(providers.map(({ name }) => name)).size === providers.length, {
    error: 'Two providers have the same name',
  });

const RpcConfigFileSchema = z.object({
  networks: z.record(z.string(), NetworkProvidersSchema),
});

export type ProviderTransport = z.infer<typeof ProviderTransportSchema>;
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;
export type RpcConfigFile = z.infer<typeof RpcConfigFileSchema>;
export type NetworkProviders = ReadonlyMap<string, readonly ProviderEntry[]>;

type ProviderSettings = Pick<
  WorkerConfig,
  'RPC_CONFIG_JSON' | 'RPC_CONFIG_PATH' | 'enabledNetworks' | 'providerAuth'
>;

/** Of every enabled network. Without a config, testnets get the public nodes of the registry. */
export function resolveProviders({
  enabledNetworks,
  providerAuth,
  ...source
}: ProviderSettings): NetworkProviders {
  const config = readRpcConfig(source);
  return new Map(
    enabledNetworks.map((network) => {
      const listed = config === undefined ? listPublicProviders(network) : config.networks[network];
      if (!listed?.length) throw new Error(`Config error: no provider for ${network}`);
      const providers = listed.map((provider) => withAuthHeader(provider, network, providerAuth));
      const problem = driverOf(network)?.findConfigProblem?.(providers);
      if (problem !== undefined) throw new Error(`Config error: ${network} ${problem}`);
      return [network, providers];
    }),
  );
}

export function parseRpcConfigJson(json: string): RpcConfigFile {
  return RpcConfigFileSchema.parse(JSON.parse(json));
}

function readRpcConfig({
  RPC_CONFIG_JSON: json,
  RPC_CONFIG_PATH: path,
}: Pick<ProviderSettings, 'RPC_CONFIG_JSON' | 'RPC_CONFIG_PATH'>): RpcConfigFile | undefined {
  if (json?.trim()) return parseRpcConfigJson(json);
  if (path?.trim()) return parseRpcConfigJson(readFileSync(path, 'utf8'));
  return undefined;
}

function listPublicProviders(network: string): readonly ProviderEntry[] {
  if (isMainnet(network)) {
    throw new Error(
      `Config error: ${network} is a mainnet, so RPC_CONFIG_JSON or RPC_CONFIG_PATH must name its providers`,
    );
  }
  return getPublicRpcs(network).map((url, index) =>
    ProviderEntrySchema.parse({
      name: `public-${String(index + 1)}`,
      url,
      transport: driverOf(network)?.inferPublicRpcTransport?.(url),
    }),
  );
}

function driverOf(network: string): ChainFamilyDriver | undefined {
  return CHAIN_FAMILIES.get(network.split(':')[0] ?? '');
}

function isMainnet(network: string): boolean {
  return getSnapshot().networks.some(({ caip2, testnet }) => caip2 === network && !testnet);
}

function withAuthHeader(
  provider: ProviderEntry,
  network: string,
  providerAuth: Readonly<Record<string, AuthHeaders>>,
): ProviderEntry {
  if (provider.auth === undefined) return provider;
  const authHeaders = providerAuth[provider.auth];
  if (authHeaders === undefined) {
    throw new Error(
      `Config error: provider "${provider.name}" on ${network} needs ${provider.auth}, which is not set`,
    );
  }
  return { ...provider, headers: { ...provider.headers, ...authHeaders } };
}
