import { readFileSync } from 'node:fs';
import { PROVIDER_AUTH_VARIABLE, type AuthHeaders, type WorkerConfig } from '@app/domain';
import type { Network, RegistryClient } from '@zkpay/registry';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import { z } from 'zod';
import { CHAIN_FAMILIES } from './families/index.js';
import { listDeployedNetworks, listServedNetworks } from './registry.js';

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

const ConfirmationsSchema = z.record(z.string(), z.number().int().positive()).optional();

const RpcConfigFileSchema = z.object({
  confirmations: ConfirmationsSchema,
  networks: z
    .record(z.string(), NetworkProvidersSchema)
    .refine((networks) => Object.keys(networks).length > 0, { error: 'Name at least one network' }),
});

export type ProviderTransport = z.infer<typeof ProviderTransportSchema>;
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;
export type RpcConfigFile = z.infer<typeof RpcConfigFileSchema>;

export interface NetworkProviders {
  readonly network: Network;
  readonly providers: readonly ProviderEntry[];
  /** Optional confirmation-depth override from `rpc-config.json`. */
  readonly confirmations?: number | undefined;
}

type RpcConfigSource = Pick<WorkerConfig, 'RPC_CONFIG_JSON' | 'RPC_CONFIG_PATH'>;

/** Without a config, the testnets get the public nodes of the registry and the mainnets are left out. */
export function resolveProviders(
  { providerAuth, ...source }: RpcConfigSource & Pick<WorkerConfig, 'providerAuth'>,
  networks: readonly Network[],
): readonly NetworkProviders[] {
  const config = readRpcConfig(source);
  const reachable = config === undefined ? networks.filter(({ testnet }) => testnet) : networks;
  return reachable.map((network) => {
    const { caip2, family } = network;
    const listed = config === undefined ? listPublicProviders(network) : config.networks[caip2];
    if (!listed?.length) throw new Error(`Config error: no provider for ${caip2}`);
    const providers = listed.map((provider) => withAuthHeader(provider, caip2, providerAuth));
    const problem = CHAIN_FAMILIES.get(family)?.findConfigProblem?.(providers);
    if (problem !== undefined) throw new Error(`Config error: ${caip2} ${problem}`);
    const confirmations = config?.confirmations?.[caip2];
    return {
      network,
      providers,
      ...(confirmations !== undefined && { confirmations }),
    };
  });
}

/** For somebody who chooses their networks by the nodes that they configure. */
export function listConfiguredNetworks(
  source: RpcConfigSource,
  registry: RegistryClient,
): readonly Network[] {
  const config = readRpcConfig(source);
  if (config === undefined) return listServedNetworks(registry);
  const deployed = listDeployedNetworks(registry);
  return Object.keys(config.networks).map((caip2) => {
    const network = deployed.find((candidate) => candidate.caip2 === caip2);
    if (network !== undefined) return network;
    throw new Error(
      `Config error: the RPC config names ${caip2}, where the registry has no contract`,
    );
  });
}

export function parseRpcConfigJson(json: string): RpcConfigFile {
  return RpcConfigFileSchema.parse(JSON.parse(json));
}

function readRpcConfig({
  RPC_CONFIG_JSON: json,
  RPC_CONFIG_PATH: path,
}: RpcConfigSource): RpcConfigFile | undefined {
  if (json?.trim()) return parseRpcConfigJson(json);
  if (path?.trim()) return parseRpcConfigJson(readFileSync(path, 'utf8'));
  return undefined;
}

function listPublicProviders({ caip2, family }: Network): readonly ProviderEntry[] {
  return getPublicRpcs(caip2).map((url, index) =>
    ProviderEntrySchema.parse({
      name: `public-${String(index + 1)}`,
      url,
      transport: CHAIN_FAMILIES.get(family)?.inferPublicRpcTransport?.(url),
    }),
  );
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
