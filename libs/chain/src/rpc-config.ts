import { readFileSync } from 'node:fs';
import { PROVIDER_AUTH_VARIABLE, type AuthHeaders, type WorkerConfig } from '@app/domain';
import type { Network } from '@zkpay/registry';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import { z } from 'zod';
import { CHAIN_FAMILIES } from './families/index.js';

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

export interface NetworkProviders {
  readonly network: Network;
  readonly providers: readonly ProviderEntry[];
}

type RpcConfigSource = Pick<WorkerConfig, 'RPC_CONFIG_JSON' | 'RPC_CONFIG_PATH'>;

/** Without a config, testnets get the public nodes of the registry. */
export function resolveProviders(
  { providerAuth, ...source }: RpcConfigSource & Pick<WorkerConfig, 'providerAuth'>,
  networks: readonly Network[],
): readonly NetworkProviders[] {
  const config = readRpcConfig(source);
  return networks.map((network) => {
    const { caip2, family } = network;
    const listed = config === undefined ? listPublicProviders(network) : config.networks[caip2];
    if (!listed?.length) throw new Error(`Config error: no provider for ${caip2}`);
    const providers = listed.map((provider) => withAuthHeader(provider, caip2, providerAuth));
    const problem = CHAIN_FAMILIES.get(family)?.findConfigProblem?.(providers);
    if (problem !== undefined) throw new Error(`Config error: ${caip2} ${problem}`);
    return { network, providers };
  });
}

/** For somebody who serves only the networks that they configured nodes for. */
export function listConfiguredNetworks(
  source: RpcConfigSource,
  served: readonly Network[],
): readonly Network[] {
  const config = readRpcConfig(source);
  if (config === undefined) return served;
  return Object.keys(config.networks).map((caip2) => {
    const network = served.find((candidate) => candidate.caip2 === caip2);
    if (network !== undefined) return network;
    throw new Error(`Config error: the RPC config names ${caip2}, which is not open in the registry`);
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

function listPublicProviders({ caip2, family, testnet }: Network): readonly ProviderEntry[] {
  if (!testnet) {
    throw new Error(
      `Config error: ${caip2} is a mainnet, so RPC_CONFIG_JSON or RPC_CONFIG_PATH must name its providers`,
    );
  }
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
