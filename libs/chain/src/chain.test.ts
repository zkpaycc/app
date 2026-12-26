import { SNAPSHOT_SHA256 } from '@zkpay/registry';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  ContractCallError,
  HashDisagreementError,
  ReadOnlyProviderError,
  RegistryProvider,
  RpcProviderPool,
  loadRpcConfig,
  resolveRpcConfigForNetworks,
  type CallOptions,
} from './index.js';

const CAPABILITIES = { trace: false, archive: false, maxLogRange: 2_000, maxOrList: 200 };

describe('@app/chain RegistryProvider & RpcProviderPool (MON-03)', () => {
  it('loads and verifies the bundled hash-pinned registry snapshot and enforces prod override guard', () => {
    const provider = new RegistryProvider({
      nodeEnv: 'production',
      enabledNetworks: ['eip155:8453', 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp', 'sui:mainnet'],
    });
    expect(provider.sha256).toBe(SNAPSHOT_SHA256);
    expect(provider.rawBytes.length).toBeGreaterThan(100);
    expect(provider.isNetworkEnabled('eip155:8453')).toBe(true);
    expect(provider.isNetworkEnabled('eip155:999999')).toBe(false);

    expect(
      () => new RegistryProvider({ nodeEnv: 'production', overridePath: '/tmp/foo.json' }),
    ).toThrow(/REGISTRY_OVERRIDE_PATH/);

    expect(
      () => new RegistryProvider({ nodeEnv: 'test', enabledNetworks: ['eip155:99999999'] }),
    ).toThrow(/unknown network/);
  });

  it('OPS-07: refuses any mainnet CAIP-2 in ENABLED_NETWORKS when testnetOnly is true and loads RPC_CONFIG_JSON', () => {
    expect(
      () =>
        new RegistryProvider({
          nodeEnv: 'production',
          testnetOnly: true,
          enabledNetworks: ['eip155:84532', 'eip155:8453'],
        }),
    ).toThrow(/mainnet network "eip155:8453"/);

    expect(
      () =>
        new RegistryProvider({
          nodeEnv: 'production',
          testnetOnly: true,
          enabledNetworks: ['solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp'],
        }),
    ).toThrow(/mainnet network/);

    expect(
      () =>
        new RegistryProvider({
          nodeEnv: 'production',
          testnetOnly: true,
          enabledNetworks: ['sui:mainnet'],
        }),
    ).toThrow(/mainnet network/);

    const staging = new RegistryProvider({
      nodeEnv: 'production',
      testnetOnly: true,
      enabledNetworks: [
        'eip155:11155111',
        'eip155:84532',
        'eip155:97',
        'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
        'sui:testnet',
      ],
    });
    expect(staging.isNetworkEnabled('eip155:84532')).toBe(true);
    expect(staging.isNetworkEnabled('sui:testnet')).toBe(true);

    const parsed = loadRpcConfig({
      rpcConfigJson: JSON.stringify({
        networks: {
          'eip155:84532': [{ name: 'primary', url: 'https://sepolia.base.org' }],
        },
      }),
    });
    expect(parsed?.networks['eip155:84532']?.[0]?.url).toBe('https://sepolia.base.org');

    const fallback = resolveRpcConfigForNetworks({
      RPC_CONFIG_JSON: undefined,
      RPC_CONFIG_PATH: undefined,
      providerAuth: {},
      enabledNetworks: [
        'eip155:11155111',
        'eip155:84532',
        'eip155:97',
        'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
        'sui:testnet',
      ],
    });
    expect(fallback?.networks['eip155:84532']?.length).toBeGreaterThanOrEqual(1);
    expect(fallback?.networks['sui:testnet']).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ transport: 'graphql' }),
        expect.objectContaining({ transport: 'grpc' }),
      ]),
    );
  });

  it('strictly refuses every write/broadcast RPC method on the read-only pool', async () => {
    const pool = new RpcProviderPool({
      network: 'eip155:8453',
      providers: [
        {
          name: 'p1',
          url: 'https://rpc1.example.com',
          capabilities: { trace: true, archive: true, maxLogRange: 2000, maxOrList: 200 },
        },
      ],
    });

    for (const writeMethod of [
      'eth_sendRawTransaction',
      'eth_sendTransaction',
      'sendTransaction',
      'sui_executeTransactionBlock',
    ]) {
      await expect(
        pool.jsonRpc(writeMethod, [], { methodClass: 'block' }),
      ).rejects.toBeInstanceOf(ReadOnlyProviderError);
    }
  });

  it('fails over across timeout + null-block providers to a healthy provider and tracks metrics', async () => {
    const pool = new RpcProviderPool({
      network: 'eip155:8453',
      timeoutsMs: { head: 40, block: 40, trace: 40 },
      jitterMs: 0,
      providers: [
        {
          name: 'slow',
          url: 'https://slow.example.com',
          capabilities: { trace: true, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'null-block',
          url: 'https://null.example.com',
          capabilities: { trace: true, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'healthy',
          url: 'https://healthy.example.com',
          capabilities: { trace: true, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
      fetchFn: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        if (url.includes('slow')) {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          });
        }
        if (url.includes('null')) {
          return Promise.resolve(
            new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }), { status: 200 }),
          );
        }
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x100' }), { status: 200 }),
        );
      },
    });

    const res = await pool.jsonRpc<string>(
      'eth_blockNumber',
      [],
      { methodClass: 'head' },
      (v) => typeof v === 'string' && v.startsWith('0x'),
    );
    expect(res.value).toBe('0x100');
    expect(res.providerName).toBe('healthy');

    pool.recordStrike('null-block');
    const metrics = pool.getMetrics();
    expect(metrics.find((m) => m.name === 'slow')?.errors).toBe(1);
    expect(metrics.find((m) => m.name === 'null-block')?.strikes).toBe(1);
    expect(metrics.find((m) => m.name === 'healthy')?.calls).toBe(1);
  });

  it('enforces head quorum (lowest tip) and blocks confirmation on hash disagreement', async () => {
    const pool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'a',
          url: 'https://a.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'b',
          url: 'https://b.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
    });

    const tip = await pool.quorumTip((p) => Promise.resolve(p.name === 'a' ? 500n : 498n));
    expect(tip).toBe(498n);

    await expect(
      pool.quorumBlockHash(498n, (p) =>
        Promise.resolve(p.name === 'a' ? '0xaaa' : '0xbbb'),
      ),
    ).rejects.toBeInstanceOf(HashDisagreementError);

    const agreed = await pool.quorumBlockHash(498n, () => Promise.resolve('0xccc'));
    expect(agreed).toBe('0xccc');
  });

  it('executes JSON-RPC batch calls in one HTTP round-trip, falls back when batch is rejected, and refuses writes', async () => {
    let httpCalls = 0;
    const batchPool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'batched',
          url: 'https://batched.example.com',
          capabilities: {
            trace: false,
            archive: false,
            blockReceipts: true,
            maxBatchSize: 8,
            maxLogRange: 1000,
            maxOrList: 100,
          },
        },
      ],
      fetchFn: (_input, init) => {
        httpCalls += 1;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as Array<{
          id: number;
          method: string;
        }>;
        // Return responses out-of-order to verify strict `id` mapping
        const resp = body
          .slice()
          .reverse()
          .map((req) =>
            req.method === 'eth_getBlockReceipts'
              ? { jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'method not found' } }
              : { jsonrpc: '2.0', id: req.id, result: `ok:${req.method}` },
          );
        return Promise.resolve(new Response(JSON.stringify(resp), { status: 200 }));
      },
    });

    await expect(
      batchPool.jsonRpcBatch(
        [
          { method: 'eth_blockNumber', params: [] },
          { method: 'eth_sendRawTransaction', params: ['0x00'] },
        ],
        { methodClass: 'block' },
      ),
    ).rejects.toBeInstanceOf(ReadOnlyProviderError);

    const { results } = await batchPool.jsonRpcBatch<string>(
      [
        { method: 'eth_blockNumber', params: [] },
        { method: 'eth_getBlockReceipts', params: ['0x1'] },
      ],
      { methodClass: 'block' },
    );
    expect(httpCalls).toBe(1);
    expect(results[0]).toEqual({ ok: true, result: 'ok:eth_blockNumber' });
    expect(results[1]).toEqual({
      ok: false,
      error: { code: -32601, message: 'method not found' },
    });

    // Provider rejecting HTTP batch (400) transparently falls back to individual calls and caches capability
    let fallbackCalls = 0;
    const noBatchPool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'nobatch',
          url: 'https://nobatch.example.com',
          capabilities: {
            trace: false,
            archive: false,
            blockReceipts: true,
            maxBatchSize: 8,
            maxLogRange: 1000,
            maxOrList: 100,
          },
        },
      ],
      fetchFn: (_input, init) => {
        fallbackCalls += 1;
        const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as unknown;
        if (Array.isArray(parsed)) {
          return Promise.resolve(new Response('Batch not supported', { status: 400 }));
        }
        const single = parsed as { id: number; method: string };
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: single.id, result: single.method }), {
            status: 200,
          }),
        );
      },
    });

    const fb1 = await noBatchPool.jsonRpcBatch<string>(
      [
        { method: 'eth_blockNumber', params: [] },
        { method: 'eth_chainId', params: [] },
      ],
      { methodClass: 'block' },
    );
    expect(fb1.results).toEqual([
      { ok: true, result: 'eth_blockNumber' },
      { ok: true, result: 'eth_chainId' },
    ]);
    expect(fallbackCalls).toBe(3); // 1 rejected batch + 2 single calls
    expect(noBatchPool.isCapabilitySupported('nobatch', 'batch')).toBe(false);

    // Second call skips rejected batch immediately
    await noBatchPool.jsonRpcBatch<string>([{ method: 'eth_blockNumber', params: [] }], {
      methodClass: 'block',
    });
    expect(fallbackCalls).toBe(4);
  });

  it('fails over immediately and applies cooldown on HTTP 429 and in-batch -32011 rate limits, and paces batch call weight', async () => {
    let now = 10_000;
    let p1Hits = 0;
    let p2Hits = 0;

    const rlPool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      nowFn: () => now,
      providers: [
        {
          name: 'p1-limited',
          url: 'https://p1.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'p2-backup',
          url: 'https://p2.example.com',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
      fetchFn: (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as Array<{ id: number }>;
        if (url.includes('p1')) {
          p1Hits += 1;
          // Return HTTP 200 with an in-batch `-32011 request limit reached` item!
          return Promise.resolve(
            new Response(
              JSON.stringify([
                { jsonrpc: '2.0', id: 0, result: '0x1' },
                { jsonrpc: '2.0', id: 1, error: { code: -32011, message: 'request limit reached' } },
              ]),
              { status: 200 },
            ),
          );
        }
        p2Hits += 1;
        return Promise.resolve(
          new Response(
            JSON.stringify(body.map((req) => ({ jsonrpc: '2.0', id: req.id, result: '0xok' }))),
            { status: 200 },
          ),
        );
      },
    });

    // Call 1: p1 returns in-batch -32011 -> pool puts p1 on cooldown & fails over to p2!
    const r1 = await rlPool.jsonRpcBatch<string>(
      [
        { method: 'eth_getBlockByNumber', params: ['0x1', true] },
        { method: 'eth_getBlockReceipts', params: ['0x1'] },
      ],
      { methodClass: 'block' },
    );
    expect(r1.providerName).toBe('p2-backup');
    expect(p1Hits).toBe(1);
    expect(p2Hits).toBe(1);

    // Call 2 (500ms later, still within 1.5s cooldown): skips p1 completely!
    now += 500;
    const r2 = await rlPool.jsonRpcBatch<string>(
      [
        { method: 'eth_getBlockByNumber', params: ['0x2', true] },
        { method: 'eth_getBlockReceipts', params: ['0x2'] },
      ],
      { methodClass: 'block' },
    );
    expect(r2.providerName).toBe('p2-backup');
    expect(p1Hits).toBe(1);
    expect(p2Hits).toBe(2);

    // After cooldown expires (2s later): p1 is probed again
    now += 2_000;
    const r3 = await rlPool.jsonRpcBatch<string>(
      [
        { method: 'eth_getBlockByNumber', params: ['0x3', true] },
        { method: 'eth_getBlockReceipts', params: ['0x3'] },
      ],
      { methodClass: 'block' },
    );
    expect(r3.providerName).toBe('p2-backup');
    expect(p1Hits).toBe(2);
    expect(p2Hits).toBe(3);

    // Batch call weight pacing: 4-call batch at 40 rps spaces consecutive batches by ~100ms
    const pacedPool = new RpcProviderPool({
      network: 'eip155:8453',
      jitterMs: 0,
      providers: [
        {
          name: 'paced',
          url: 'https://paced.example.com',
          capabilities: {
            trace: false,
            archive: false,
            maxLogRange: 1000,
            maxOrList: 100,
            rateLimitRps: 40,
          },
        },
      ],
      fetchFn: (_input, init) => {
        const body = JSON.parse(typeof init?.body === 'string' ? init.body : '[]') as Array<{ id: number }>;
        return Promise.resolve(
          new Response(
            JSON.stringify(body.map((req) => ({ jsonrpc: '2.0', id: req.id, result: '0x1' }))),
            { status: 200 },
          ),
        );
      },
    });
    const calls4 = Array.from({ length: 4 }, (_, idx) => ({
      method: 'eth_getBlockByNumber',
      params: [`0x${String(idx)}`, false],
    }));
    const t0 = Date.now();
    await pacedPool.jsonRpcBatch<string>(calls4, { methodClass: 'block' });
    await pacedPool.jsonRpcBatch<string>(calls4, { methodClass: 'block' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(80);
  });

  it('routes transport-tagged providers cleanly across gRPC, GraphQL, and JSON-RPC on the same pool', async () => {
    const pool = new RpcProviderPool({
      network: 'sui:mainnet',
      jitterMs: 0,
      providers: [
        {
          name: 'sui-graphql',
          url: 'https://graphql.mainnet.sui.io/graphql',
          transport: 'graphql',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'sui-grpc-primary',
          url: 'https://sui-grpc.publicnode.com:443',
          transport: 'grpc',
          capabilities: { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 },
        },
        {
          name: 'sui-grpc-archive',
          url: 'https://archive.mainnet.sui.io:443',
          transport: 'grpc',
          capabilities: { trace: false, archive: true, maxLogRange: 1000, maxOrList: 100 },
        },
      ],
    });

    expect(pool.getProvidersForTransport('grpc').map((p) => p.name)).toEqual([
      'sui-grpc-primary',
      'sui-grpc-archive',
    ]);
    expect(pool.getProvidersForTransport('graphql').map((p) => p.name)).toEqual(['sui-graphql']);

    const grpcHit = await pool.read(
      'sui.grpc.getServiceInfo',
      { methodClass: 'head', requireTransport: 'grpc' },
      (provider) => Promise.resolve(provider.name),
    );
    expect(grpcHit.value).toBe('sui-grpc-primary');

    const archiveGrpcHit = await pool.read(
      'sui.grpc.getCheckpoint',
      { methodClass: 'block', requireTransport: 'grpc', requireArchive: true },
      (provider) => Promise.resolve(provider.name),
    );
    expect(archiveGrpcHit.value).toBe('sui-grpc-archive');

    const gqlHit = await pool.read(
      'sui.graphql.query',
      { methodClass: 'block', requireTransport: 'graphql' },
      (provider) => Promise.resolve(provider.name),
    );
    expect(gqlHit.value).toBe('sui-graphql');
  });

  describe('circuit breaker', () => {
    const failing = { methodClass: 'transaction' } as const;

    function newPool(answer: object, names = ['node']): RpcProviderPool {
      return new RpcProviderPool({
        network: 'solana:mainnet',
        jitterMs: 0,
        providers: names.map((name) => ({
          name,
          url: `https://${name}.example.com`,
          capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 },
        })),
        fetchFn: () => Promise.resolve(Response.json({ jsonrpc: '2.0', id: 1, ...answer })),
      });
    }

    async function askInVain(pool: RpcProviderPool, options: CallOptions): Promise<void> {
      for (let i = 0; i < 25; i += 1) {
        const call = pool.jsonRpc('getTransaction', [], options, (value) => value === 'found');
        await expect(call).rejects.toThrow();
      }
    }

    it('opens for the failing kind of request only', async () => {
      const pool = newPool({ result: 'wrong' });
      await askInVain(pool, failing);
      expect(pool.getMetrics()[0]?.openBreakers).toEqual(['transaction']);
      expect((await pool.jsonRpc('getBlock', [], { methodClass: 'block' })).value).toBe('wrong');
    });

    it('stays closed when a provider does not know the answer yet', async () => {
      const pool = newPool({ result: null });
      const patient: CallOptions = { ...failing, isInconclusive: (value) => value === null };
      for (let i = 0; i < 25; i += 1) {
        expect((await pool.jsonRpc('getTransaction', [], patient)).value).toBeNull();
      }
      expect(pool.getMetrics()[0]?.openBreakers).toEqual([]);

      await askInVain(pool, failing);
      expect(pool.getMetrics()[0]?.openBreakers).toEqual(['transaction']);
    });

    it.each([
      { code: 3, message: 'execution reverted' },
      { code: -32000, message: 'out of gas' },
      { code: -32000, message: 'invalid opcode: INVALID' },
      { code: -32000, message: 'invalid jump destination' },
      { code: -32000, message: 'gas required exceeds allowance (100000)' },
      { code: -32003, message: 'out of gas: gas required exceeds: 100000' },
      { code: -32003, message: 'EVM error: InvalidFEOpcode' },
    ])('stays closed when a contract fails with "$message", and asks no other provider', async (error) => {
      const pool = newPool({ error }, ['node', 'other']);
      for (let i = 0; i < 25; i += 1) {
        const call = pool.jsonRpc('eth_call', [], { methodClass: 'block' });
        await expect(call).rejects.toEqual(new ContractCallError(error.message));
      }
      expect(pool.getMetrics()).toMatchObject([
        { name: 'node', calls: 25, errors: 0, openBreakers: [] },
        { name: 'other', calls: 0 },
      ]);
    });
  });

  describe('RpcProviderPool rate-limit cooldown', () => {
    let now: number;
    let calls: string[];
    let limitHeaders: Record<string, string>;
    let pool: RpcProviderPool;

    beforeEach(() => {
      now = 1_000_000;
      calls = [];
      limitHeaders = {};
      pool = new RpcProviderPool({
        network: 'solana:devnet',
        jitterMs: 0,
        nowFn: () => now,
        providers: [{ name: 'only', url: 'https://rpc.example.com', capabilities: CAPABILITIES }],
        fetchFn: (_input, init) => {
          const { method } = JSON.parse(init?.body as string) as { method: string };
          calls.push(method);
          return Promise.resolve(
            method === 'getBlock'
              ? new Response('', { status: 429, headers: limitHeaders })
              : new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 7 })),
          );
        },
      });
    });

    const getBlock = (): Promise<unknown> =>
      pool.jsonRpc('getBlock', [1], { methodClass: 'block' });
    const getSlot = (): Promise<unknown> => pool.jsonRpc('getSlot', [], { methodClass: 'head' });

    it('holds back the whole provider', async () => {
      await expect(getBlock()).rejects.toThrow('HTTP 429');

      await expect(getSlot()).rejects.toThrow('no healthy providers');
      expect(calls).toEqual(['getBlock']);
    });

    it('holds back one method when the provider says only that one is used up', async () => {
      limitHeaders = { 'x-ratelimit-method-remaining': '-1', 'x-ratelimit-rps-remaining': '242' };

      await expect(getBlock()).rejects.toThrow('HTTP 429');
      await getSlot();

      await expect(getBlock()).rejects.toThrow('no healthy providers');
      expect(calls).toEqual(['getBlock', 'getSlot']);
    });

    it('counts calls limited at the same time as one limit', async () => {
      await Promise.allSettled(Array.from({ length: 8 }, getBlock));
      now += 1_500;

      await getSlot();

      expect(calls.at(-1)).toBe('getSlot');
    });
  });

  it('never sends JSON-RPC to a gRPC provider', async () => {
    const urls: string[] = [];
    const pool = new RpcProviderPool({
      network: 'solana:devnet',
      jitterMs: 0,
      providers: [
        { name: 'push', url: 'https://grpc.example', transport: 'grpc', capabilities: CAPABILITIES },
        { name: 'http', url: 'https://http.example', capabilities: CAPABILITIES },
      ],
      fetchFn: (input) => {
        urls.push(input as string);
        return Promise.resolve(new Response(JSON.stringify([{ id: 0, result: 1 }])));
      },
    });

    await pool.jsonRpcBatch([{ method: 'getSlot', params: [] }], { methodClass: 'head' });
    await pool.jsonRpc('getSlot', [], { methodClass: 'head' }).catch(() => undefined);

    expect(urls).toEqual(['https://http.example', 'https://http.example']);
  });

  describe('RpcProviderPool.stream', () => {
    let pool: RpcProviderPool;

    beforeEach(() => {
      pool = new RpcProviderPool({
        network: 'sui:mainnet',
        providers: [
          { name: 'http', url: 'https://a.example', transport: 'json-rpc', capabilities: CAPABILITIES },
          { name: 'first', url: 'https://b.example', transport: 'grpc', capabilities: CAPABILITIES },
          { name: 'second', url: 'https://c.example', transport: 'grpc', capabilities: CAPABILITIES },
        ],
      });
    });

    const { signal } = new AbortController();

    it('moves to the next provider of that transport when one drops', async () => {
      const opened: string[] = [];

      await pool.stream('grpc', signal, ({ name }) => {
        opened.push(name);
        return name === 'first' ? Promise.reject(new Error('dropped')) : Promise.resolve();
      });

      expect(opened).toEqual(['first', 'second']);
    });

    it('names what went wrong at every provider when all of them drop', async () => {
      await expect(
        pool.stream('grpc', signal, ({ name }) => Promise.reject(new Error(`${name} is down`))),
      ).rejects.toThrow('first: first is down; second: second is down');
    });

    it('stops at an abort without trying another provider', async () => {
      const controller = new AbortController();
      const opened: string[] = [];

      await pool.stream('grpc', controller.signal, ({ name }) => {
        opened.push(name);
        controller.abort();
        return Promise.reject(new Error('cancelled'));
      });

      expect(opened).toEqual(['first']);
    });
  });
});
