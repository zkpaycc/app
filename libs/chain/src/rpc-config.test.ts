import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Network } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { openTemporaryFolder } from '../../../test/temporary-folder.js';
import { RegistryProvider, listServedNetworks } from './registry.js';
import {
  listConfiguredNetworks,
  parseRpcConfigJson,
  resolveProviders,
  type NetworkProviders,
  type ProviderEntry,
} from './rpc-config.js';

const BASE = 'eip155:8453';
const BASE_SEPOLIA = 'eip155:84532';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const NODE = { name: 'node', url: 'https://rpc.example.test' };

const { client: registry } = new RegistryProvider();

const networkOf = (caip2: string): Network => registry.getNetwork(caip2) ?? expect.unreachable();

const NO_SETTINGS = { RPC_CONFIG_JSON: undefined, RPC_CONFIG_PATH: undefined, providerAuth: {} };

function resolve(
  settings: Partial<Parameters<typeof resolveProviders>[0]>,
  networks: readonly string[] = [DEVNET],
): readonly NetworkProviders[] {
  return resolveProviders({ ...NO_SETTINGS, ...settings }, networks.map(networkOf));
}

const jsonWith = (...providers: object[]): string =>
  JSON.stringify({ networks: { [DEVNET]: providers } });

describe('resolveProviders', () => {
  it('reads the providers from the variable', () => {
    expect(resolve({ RPC_CONFIG_JSON: jsonWith(NODE) })).toEqual([
      { network: networkOf(DEVNET), providers: [{ ...NODE, capabilities: { trace: false } }] },
    ]);
  });

  it('reads the providers from the file', async () => {
    await using resources = new AsyncDisposableStack();
    const path = join(await openTemporaryFolder(resources), 'rpc.json');
    await writeFile(path, jsonWith(NODE));

    expect(resolve({ RPC_CONFIG_PATH: path })).toMatchObject([{ providers: [NODE] }]);
  });

  it('leaves out a network that is not asked for, also when a key for it is missing', () => {
    const json = jsonWith({ ...NODE, auth: 'SOLANA_RPC_AUTH' });

    expect(resolve({ RPC_CONFIG_JSON: json }, [])).toEqual([]);
  });

  it('falls back to the public nodes, each with its protocol', () => {
    const [base, sui] = resolve({}, [BASE_SEPOLIA, 'sui:testnet']);

    expect(base?.providers[0]).toMatchObject({ name: 'public-1' });
    const transports = sui?.providers.map(({ transport }) => transport);
    expect(new Set(transports)).toEqual(new Set(['graphql', 'grpc']));
  });

  it('refuses to fall back to the public nodes for a mainnet', () => {
    expect(() => resolve({}, [BASE_SEPOLIA, BASE])).toThrow(
      `${BASE} is a mainnet, so RPC_CONFIG_JSON or RPC_CONFIG_PATH must name its providers`,
    );
  });

  it('refuses a config that leaves a network out', () => {
    expect(() => resolve({ RPC_CONFIG_JSON: jsonWith(NODE) }, [DEVNET, BASE_SEPOLIA])).toThrow(
      `Config error: no provider for ${BASE_SEPOLIA}`,
    );
  });

  it('refuses a testnet that has no public node', () => {
    const network = { ...networkOf(BASE_SEPOLIA), caip2: 'eip155:777' };

    expect(() => resolveProviders(NO_SETTINGS, [network])).toThrow(
      'Config error: no provider for eip155:777',
    );
  });

  it.each([
    ['without providers', jsonWith()],
    ['with a URL that is none', jsonWith({ ...NODE, url: 'node' })],
    ['with an unknown transport', jsonWith({ ...NODE, transport: 'websocket' })],
    ['with a limit of no calls', jsonWith({ ...NODE, capabilities: { rateLimitRps: 0 } })],
    ['with one name for two nodes', jsonWith(NODE, { ...NODE, url: 'https://rpc-2.example.test' })],
    ['that is no JSON', '{'],
  ])('refuses a config %s', (_, json) => {
    expect(() => resolve({ RPC_CONFIG_JSON: json })).toThrow();
  });

  describe('for a provider with a key', () => {
    const PAID = { ...NODE, name: 'paid', auth: 'SOLANA_GRPC_AUTH' };
    const providerAuth = {
      SOLANA_GRPC_AUTH: { 'x-token': 'grpc-key' },
      SOLANA_RPC_AUTH: { 'x-api-key': 'http-key' },
    };
    const headersOf = (provider: object): ProviderEntry['headers'] =>
      resolve({ RPC_CONFIG_JSON: jsonWith(provider), providerAuth })[0]?.providers[0]?.headers;

    it('adds the header of the variable that it names', () => {
      expect(headersOf(PAID)).toEqual({ 'x-token': 'grpc-key' });
      expect(headersOf({ ...PAID, headers: { 'x-region': 'eu' } })).toEqual({
        'x-region': 'eu',
        'x-token': 'grpc-key',
      });
    });

    it('gives no key to one that names no variable', () => {
      expect(headersOf(NODE)).toBeUndefined();
    });

    it('names the variable that is missing', () => {
      expect(() => resolve({ RPC_CONFIG_JSON: jsonWith(PAID) })).toThrow(
        `Config error: provider "paid" on ${DEVNET} needs SOLANA_GRPC_AUTH, which is not set`,
      );
    });

    it('refuses a variable that holds another secret', () => {
      expect(() => headersOf({ ...PAID, auth: 'JWT_SECRET' })).toThrow(/auth/);
    });
  });

  describe('for a Sui network', () => {
    const PAID = { ...NODE, name: 'paid', auth: 'SUI_GRPC_AUTH' };
    const resolveSui = (...providers: object[]): readonly NetworkProviders[] =>
      resolve(
        {
          RPC_CONFIG_JSON: JSON.stringify({ networks: { 'sui:mainnet': providers } }),
          providerAuth: { SUI_GRPC_AUTH: { 'x-token': 'key' } },
        },
        ['sui:mainnet'],
      );

    it('refuses a config in which every provider needs a header', () => {
      const withRegion = { ...NODE, headers: { 'x-region': 'eu' } };

      expect(() => resolveSui(PAID, withRegion)).toThrow(
        'Config error: sui:mainnet needs a provider without a key or another header',
      );
    });

    it('takes one with a key next to one without', () => {
      expect(resolveSui(PAID, NODE)).toMatchObject([{ providers: [PAID, NODE] }]);
    });
  });
});

describe('listConfiguredNetworks', () => {
  const served = [networkOf(BASE_SEPOLIA), networkOf(DEVNET)];

  it('has only the networks that the config names', () => {
    const settings = { ...NO_SETTINGS, RPC_CONFIG_JSON: jsonWith(NODE) };

    expect(listConfiguredNetworks(settings, served)).toEqual([networkOf(DEVNET)]);
  });

  it('has every network that is served without a config', () => {
    expect(listConfiguredNetworks(NO_SETTINGS, served)).toEqual(served);
  });

  it('refuses a config that names a network that is not served', () => {
    const settings = {
      ...NO_SETTINGS,
      RPC_CONFIG_JSON: JSON.stringify({ networks: { [DEVNET]: [NODE], [BASE]: [NODE] } }),
    };

    expect(() => listConfiguredNetworks(settings, served)).toThrow(
      `Config error: the RPC config names ${BASE}, which is not open in the registry`,
    );
  });
});

describe('terraform/live/rpc-config.json', () => {
  const json = readFileSync(
    new URL('../../../terraform/live/rpc-config.json', import.meta.url),
    'utf8',
  );
  const { networks } = parseRpcConfigJson(json);

  it('has what every network that the registry opens needs, once the keys are set', () => {
    const served = listServedNetworks(registry);
    const keyNames = Object.values(networks).flatMap((providers) =>
      providers.flatMap(({ auth }) => auth ?? []),
    );
    const providerAuth = Object.fromEntries(keyNames.map((name) => [name, { 'x-key': 'key' }]));

    const resolved = resolveProviders(
      { ...NO_SETTINGS, RPC_CONFIG_JSON: json, providerAuth },
      served,
    );

    expect(resolved.map(({ network }) => network)).toEqual(served);
  });

  it.each(Object.values(networks).flat())('holds no key for $name at $url', (provider) => {
    const { search, username, password, pathname } = new URL(provider.url);

    expect(provider.headers).toBeUndefined();
    expect([search, username, password]).toEqual(['', '', '']);
    expect(pathname).not.toMatch(/[\w-]{20,}/);
  });
});
