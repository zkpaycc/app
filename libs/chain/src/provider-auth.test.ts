import { readFileSync } from 'node:fs';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { eip155ChainFamily } from './families/eip155.js';
import { createPoolSolanaReader } from './families/solana.js';
import { RpcProviderPool, parseRpcConfigJson, resolveRpcConfigForNetworks } from './index.js';

const SOLANA = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const HELIUS = {
  name: 'helius',
  url: 'https://grpc.example.test',
  transport: 'grpc',
  auth: 'SOLANA_GRPC_AUTH',
};

const resolve = (provider: object, providerAuth = {}) =>
  resolveRpcConfigForNetworks({
    RPC_CONFIG_JSON: JSON.stringify({ networks: { [SOLANA]: [provider] } }),
    RPC_CONFIG_PATH: undefined,
    enabledNetworks: [SOLANA],
    providerAuth,
  })?.networks[SOLANA]?.[0];

describe('provider auth in the RPC config', () => {
  it('sends the header of the variable a provider names', () => {
    const provider = resolve(HELIUS, {
      SOLANA_GRPC_AUTH: { 'x-token': 'grpc-key' },
      SOLANA_RPC_AUTH: { 'x-api-key': 'http-key' },
    });

    expect(provider?.headers).toEqual({ 'x-token': 'grpc-key' });
  });

  it('keeps the other headers of the provider', () => {
    const provider = resolve(
      { ...HELIUS, headers: { 'x-region': 'eu' } },
      { SOLANA_GRPC_AUTH: { 'x-token': 'grpc-key' } },
    );

    expect(provider?.headers).toEqual({ 'x-region': 'eu', 'x-token': 'grpc-key' });
  });

  it('gives no key to a provider that names no variable', () => {
    const provider = resolve(
      { name: 'public', url: 'https://rpc.example.test' },
      { SOLANA_RPC_AUTH: { 'x-api-key': 'http-key' } },
    );

    expect(provider?.headers).toBeUndefined();
  });

  it('names the variable that is missing', () => {
    expect(() => resolve(HELIUS)).toThrow(
      `Config error: provider "helius" on ${SOLANA} needs SOLANA_GRPC_AUTH, which is not set`,
    );
  });

  it('refuses to send a secret that is not a provider key', () => {
    expect(() => resolve({ ...HELIUS, auth: 'JWT_SECRET' })).toThrow(/auth/);
  });
});

describe('requests to a provider with auth', () => {
  let server: Server;
  let received: IncomingHttpHeaders[];
  let pool: RpcProviderPool;

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      received.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end('{"jsonrpc":"2.0","id":1,"result":"0x"}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    pool = new RpcProviderPool({
      network: SOLANA,
      providers: [
        {
          name: 'paid',
          url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
          headers: { 'x-api-key': 'http-key' },
          capabilities: { trace: false, archive: false, maxLogRange: 2_000, maxOrList: 200 },
        },
      ],
    });
  });

  afterEach(() => {
    server.close();
  });

  it('carry the key when the Solana reader makes them', async () => {
    await createPoolSolanaReader(pool).getGenesisHash();

    expect(received.map((headers) => headers['x-api-key'])).toEqual(['http-key']);
  });

  it('carry the key when a contract wallet signature is checked', async () => {
    await eip155ChainFamily.auth.verifyTextSignature({
      address: '0x1111111111111111111111111111111111111111',
      text: 'hello',
      signature: '0x1234',
      provider: pool.providers[0],
    });

    expect(received.length).toBeGreaterThan(0);
    expect(received.every((headers) => headers['x-api-key'] === 'http-key')).toBe(true);
  });
});

describe('terraform/live/rpc-config.json', () => {
  const { networks } = parseRpcConfigJson(
    readFileSync(new URL('../../../terraform/live/rpc-config.json', import.meta.url), 'utf8'),
  );

  it.each(Object.values(networks).flat())('holds no key for $name at $url', (provider) => {
    const urls = [provider.url, provider.wsUrl].filter((url) => url !== undefined);

    expect(provider.headers).toBeUndefined();
    for (const url of urls) {
      const { search, username, password, pathname } = new URL(url);
      expect([search, username, password]).toEqual(['', '', '']);
      expect(pathname).not.toMatch(/[\w-]{20,}/);
    }
  });
});
