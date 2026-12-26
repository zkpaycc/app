import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { openTemporaryFolder } from '../../../test/temporary-folder.js';
import { parseRpcConfigJson, resolveProviders, type ProviderEntry } from './rpc-config.js';

const BASE_SEPOLIA = 'eip155:84532';
const DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const NODE = { name: 'node', url: 'https://rpc.example.test' };

type Settings = Parameters<typeof resolveProviders>[0];

const resolve = (settings: Partial<Settings>): ReturnType<typeof resolveProviders> =>
  resolveProviders({
    RPC_CONFIG_JSON: undefined,
    RPC_CONFIG_PATH: undefined,
    enabledNetworks: [DEVNET],
    providerAuth: {},
    ...settings,
  });

const jsonWith = (...providers: object[]): string =>
  JSON.stringify({ networks: { [DEVNET]: providers } });

describe('resolveProviders', () => {
  it('reads the providers from the variable', () => {
    const providers = resolve({ RPC_CONFIG_JSON: jsonWith(NODE) });

    expect([...providers]).toEqual([[DEVNET, [{ ...NODE, capabilities: { trace: false } }]]]);
  });

  it('reads the providers from the file', async () => {
    await using resources = new AsyncDisposableStack();
    const path = join(await openTemporaryFolder(resources), 'rpc.json');
    await writeFile(path, jsonWith(NODE));

    const providers = resolve({ RPC_CONFIG_PATH: path });

    expect(providers.get(DEVNET)).toMatchObject([NODE]);
  });

  it('leaves out a network that is not enabled, also when a key for it is missing', () => {
    const json = jsonWith({ ...NODE, auth: 'SOLANA_RPC_AUTH' });

    expect(resolve({ RPC_CONFIG_JSON: json, enabledNetworks: [] }).size).toBe(0);
  });

  it('falls back to the public nodes, each with its protocol', () => {
    const providers = resolve({ enabledNetworks: [BASE_SEPOLIA, 'sui:testnet'] });

    expect(providers.get(BASE_SEPOLIA)?.[0]).toMatchObject({ name: 'public-1' });
    const transports = providers.get('sui:testnet')?.map(({ transport }) => transport);
    expect(new Set(transports)).toEqual(new Set(['graphql', 'grpc']));
  });

  it('refuses to fall back to the public nodes for a mainnet', () => {
    expect(() => resolve({ enabledNetworks: [BASE_SEPOLIA, 'eip155:8453'] })).toThrow(
      'eip155:8453 is a mainnet, so RPC_CONFIG_JSON or RPC_CONFIG_PATH must name its providers',
    );
  });

  it.each([
    ['the config', { RPC_CONFIG_JSON: jsonWith(NODE), enabledNetworks: [DEVNET, BASE_SEPOLIA] }, BASE_SEPOLIA],
    ['the registry', { enabledNetworks: ['unknown:1'] }, 'unknown:1'],
  ])('refuses an enabled network that %s has no provider for', (_, settings, network) => {
    expect(() => resolve(settings)).toThrow(`Config error: no provider for ${network}`);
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
      resolve({ RPC_CONFIG_JSON: jsonWith(provider), providerAuth }).get(DEVNET)?.[0]?.headers;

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
    const resolveSui = (...providers: object[]): ReturnType<typeof resolveProviders> =>
      resolve({
        RPC_CONFIG_JSON: JSON.stringify({ networks: { 'sui:mainnet': providers } }),
        enabledNetworks: ['sui:mainnet'],
        providerAuth: { SUI_GRPC_AUTH: { 'x-token': 'key' } },
      });

    it('refuses a config in which every provider needs a header', () => {
      const withRegion = { ...NODE, headers: { 'x-region': 'eu' } };

      expect(() => resolveSui(PAID, withRegion)).toThrow(
        'Config error: sui:mainnet needs a provider without a key or another header',
      );
    });

    it('takes one with a key next to one without', () => {
      expect(resolveSui(PAID, NODE).get('sui:mainnet')).toMatchObject([PAID, NODE]);
    });
  });
});

describe('terraform/live/rpc-config.json', () => {
  const json = readFileSync(
    new URL('../../../terraform/live/rpc-config.json', import.meta.url),
    'utf8',
  );
  const { networks } = parseRpcConfigJson(json);

  it('has what every network needs, once the keys are set', () => {
    const enabledNetworks = Object.keys(networks);
    const keyNames = Object.values(networks).flatMap((providers) =>
      providers.flatMap(({ auth }) => auth ?? []),
    );
    const providerAuth = Object.fromEntries(keyNames.map((name) => [name, { 'x-key': 'key' }]));

    const providers = resolve({ RPC_CONFIG_JSON: json, enabledNetworks, providerAuth });

    expect([...providers.keys()]).toEqual(enabledNetworks);
  });

  it.each(Object.values(networks).flat())('holds no key for $name at $url', (provider) => {
    const { search, username, password, pathname } = new URL(provider.url);

    expect(provider.headers).toBeUndefined();
    expect([search, username, password]).toEqual(['', '', '']);
    expect(pathname).not.toMatch(/[\w-]{20,}/);
  });
});
