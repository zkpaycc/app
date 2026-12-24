import { RegistryProvider, RpcProviderPool, type ProviderEntry } from '@app/chain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DenseChain, type DenseTransaction } from '../../../../test/dense-chain.js';
import { EvmNode } from '../../../../test/evm-node.js';
import type { ScannedBlock, WatchSet, WatchedDeposit } from './adapter.js';
import { EvmMonitorAdapter } from './evm.js';

const ETHEREUM = 'eip155:1';
const BASE = 'eip155:8453';

interface RpcCall {
  readonly id: number;
  readonly method: string;
  readonly params: readonly [string, boolean];
}

const header = (number: number): object => ({
  number: `0x${number.toString(16)}`,
  hash: `0xABC${String(number)}`,
  parentHash: `0xABC${String(number - 1)}`,
  timestamp: '0x1',
});

describe('EvmMonitorAdapter.finalBlockHash', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' });
  let answers: Record<string, object>;
  let backupAnswers: Record<string, object>;
  let requests: RpcCall[][];
  let adapter: EvmMonitorAdapter;

  const node = (name: string): ProviderEntry => ({
    name,
    url: `https://${name}.example.com`,
    capabilities: { trace: false, archive: false, maxLogRange: 1_000, maxOrList: 100 },
  });

  beforeEach(() => {
    answers = { '0x64': { result: header(100) }, finalized: { result: header(100) } };
    backupAnswers = {};
    requests = [];
    const pool = new RpcProviderPool({
      network: ETHEREUM,
      providers: [node('first'), node('backup')],
      jitterMs: 0,
      fetchFn: (input, init) => {
        const known = (input as string).includes('first') ? answers : backupAnswers;
        const calls = JSON.parse(init?.body as string) as RpcCall[];
        requests.push(calls);
        const results = calls.map(({ id, params: [tag] }) => ({
          jsonrpc: '2.0',
          id,
          ...(known[tag] ?? { result: null }),
        }));
        return Promise.resolve(Response.json(results));
      },
    });
    adapter = new EvmMonitorAdapter({ network: ETHEREUM, pool, registry: registry.client });
  });

  it('asks one node for the block and its final head at once', async () => {
    expect(await adapter.finalBlockHash(100n)).toBe('0xabc100');
    expect(requests).toHaveLength(1);
  });

  describe('under another finality policy', () => {
    function readUnder(finality: object | undefined): Promise<string> {
      const network = registry.client.getNetwork(ETHEREUM);
      vi.spyOn(registry.client, 'getNetwork').mockReturnValue(
        network && finality && { ...network, finality: { ...network.finality, ...finality } },
      );
      return adapter.finalBlockHash(100n);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('counts a confirmation depth from the newest block of the same node', async () => {
      for (let height = 101; height < 115; height += 1) {
        answers[`0x${height.toString(16)}`] = { result: header(height) };
      }
      answers['latest'] = { result: header(115) };
      expect(await readUnder({ kind: 'depth', value: 15 })).toBe('0xabc100');
      vi.restoreAllMocks();
      await expect(readUnder({ kind: 'depth', value: 16 })).rejects.toThrow('Invalid RPC response');
    });

    it.each([undefined, { kind: 'TBD', value: null }])('throws under %o', async (finality) => {
      answers['latest'] = { result: header(200) };
      await expect(readUnder(finality)).rejects.toThrow('No finality policy');
    });
  });

  it('asks the next node when the first one cannot tell', async () => {
    backupAnswers = { ...answers };
    answers['finalized'] = { error: { code: -39001, message: 'Unknown block' } };
    expect(await adapter.finalBlockHash(100n)).toBe('0xabc100');
  });

  it('takes the block the final head is built on, whatever a node says about the height', async () => {
    answers['finalized'] = { result: header(103) };
    answers['0x64'] = { result: { ...header(100), hash: '0xdead' } };
    answers['0x65'] = { result: header(101) };
    answers['0x66'] = { result: header(102) };
    expect(await adapter.finalBlockHash(100n)).toBe('0xabc100');
  });

  it.each([
    ['belongs to another fork', { result: { ...header(102), hash: '0xdead' } }],
    ['is missing', { result: null }],
  ])('throws when a block between the height and the final head %s', async (_, answer) => {
    answers['finalized'] = { result: header(103) };
    answers['0x65'] = { result: header(101) };
    answers['0x66'] = answer;
    await expect(adapter.finalBlockHash(100n)).rejects.toThrow();
  });

  it('takes the word of a node for a height further below the final head than a reorg reaches', async () => {
    answers['finalized'] = { result: header(165) };
    expect(await adapter.finalBlockHash(100n)).toBe('0xabc100');
    expect(requests).toHaveLength(1);
  });

  it('does not combine the answers of two nodes', async () => {
    backupAnswers = { finalized: { result: header(100) } };
    answers['finalized'] = { result: header(99) };
    await expect(adapter.finalBlockHash(100n)).rejects.toThrow();
  });

  it.each([
    ['its final head is lower', { finalized: { result: header(99) } }],
    ['it does not have the block', { '0x64': { result: null } }],
    ['it cannot tell what is final', { finalized: { error: { code: -39001, message: 'Unknown block' } } }],
  ])('throws when %s', async (_, change) => {
    Object.assign(answers, change);
    await expect(adapter.finalBlockHash(100n)).rejects.toThrow('Invalid RPC response');
  });
});

describe.each([
  ['with eth_getBlockReceipts', true],
  ['without eth_getBlockReceipts', false],
])('EvmMonitorAdapter.fetchWindow %s', (_, servesBlockReceipts) => {
  const registry = new RegistryProvider({ nodeEnv: 'test' });
  const DEPOSIT = `0x${'33'.repeat(20)}`;
  const TOKEN = `${BASE}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
  const paid: DenseTransaction = { hash: hash('a1'), paid: 2_000_000n };
  const watch: WatchSet = {
    mayContain: (address) => address.toLowerCase() === DEPOSIT,
    lookup: () => undefined,
    resolve: (address) =>
      Promise.resolve(address.toLowerCase() === DEPOSIT ? ({} as WatchedDeposit) : undefined),
    isEmpty: () => false,
    all: () => [],
  };
  let chain: DenseChain;
  let node: EvmNode;
  let adapter: EvmMonitorAdapter;

  function hash(byte: string): string {
    return `0x${byte.repeat(32)}`;
  }

  const read = (from: bigint, to = from): Promise<readonly (ScannedBlock | null)[]> =>
    adapter.fetchWindow(from, to, watch);

  const useProviders = (...names: string[]): RpcProviderPool => {
    const pool = node.pool(names);
    adapter = new EvmMonitorAdapter({ network: BASE, pool, registry: registry.client });
    return pool;
  };

  beforeEach(() => {
    chain = new DenseChain(BASE, { asset: TOKEN, deposit: DEPOSIT, depositBytes: new Uint8Array(20) });
    node = new EvmNode(chain);
    node.servesBlockReceipts = servesBlockReceipts;
    useProviders('node');
  });

  it('reads payments and sweeps, with log positions counted inside their transaction', async () => {
    chain.addBlock(100, [
      { hash: hash('b1'), paid: 5n },
      paid,
      { hash: hash('b2'), paidNative: 7n, swept: 9n },
      { hash: hash('b3'), paidNative: 11n, failed: true },
    ]);

    const [frame] = await read(100n);

    expect(frame?.candidates.map(({ txHash, source, amount }) => [txHash, source, amount])).toEqual(
      expect.arrayContaining([
        [hash('b1'), 'log:1', 5n],
        [paid.hash, 'log:1', 2_000_000n],
        [hash('b2'), 'tx', 7n],
      ]),
    );
    expect(frame?.candidates).toHaveLength(3);
    expect(frame?.sweepFacts).toMatchObject([
      { txHash: hash('b2'), source: 'log:0', merchantAmount: 9n },
    ]);
  });

  it('does not mix a block with the content of the one that replaces it', async () => {
    chain.addBlock(100, [paid]);
    const dead = chain.snapshot();
    chain.rollBackTo(99);
    chain.addBlock(100, [{ ...paid, paid: 1n }]);
    const current = chain.snapshot();

    for (const [header, content] of [
      [dead, current],
      [current, dead],
    ] as const) {
      node.answersFrom = ({ method }) => (method === 'eth_getBlockByNumber' ? header : content);
      expect(await read(100n)).toEqual([null]);

      node.answersFrom = ({ method }) => (method.includes('Receipt') ? content : header);
      expect(await read(100n)).toEqual([null]);
    }
  });

  it('leaves a block unread whose content no node has, and returns the ones before it', async () => {
    for (const height of [100, 101, 102]) {
      chain.addBlock(height, [{ ...paid, hash: hash(`c${String(height - 100)}`) }]);
    }
    const missing = chain.snapshot().blocks.get(101)?.hash;
    node.misses = ({ method, subject }) =>
      method !== 'eth_getBlockByNumber' && ['0x65', missing, hash('c1')].includes(subject);

    const frames = await read(100n, 102n);

    expect(frames[0]?.candidates).toHaveLength(1);
    expect(frames[1]).toBeNull();
  });

  it('keeps the first blocks when requests for later ones fail', async () => {
    for (let height = 100; height < 120; height += 1) chain.addBlock(height);
    node.fails = ({ subject }) => subject === '0x70';
    expect(await read(100n, 119n)).toHaveLength(10);
  });

  it('asks the next provider when the first one does not have the block yet', async () => {
    chain.addBlock(100, [paid]);
    node.misses = ({ provider }) => provider === 'behind';
    const pool = useProviders('behind', 'current');

    for (let i = 0; i < 25; i += 1) {
      const [frame] = await read(100n);
      expect(frame?.candidates).toHaveLength(1);
    }

    expect(pool.getMetrics().flatMap(({ openBreakers }) => openBreakers)).toEqual([]);
  });

  it('goes on using block receipts after a node did not know a block', async () => {
    chain.addBlock(100, [paid]);
    node.misses = ({ method }) => method === 'eth_getBlockReceipts';
    node.unknownBlockMessage = 'requested block does not exist';
    const pool = useProviders('node');

    await read(100n);

    expect(pool.isCapabilitySupported('node', 'blockReceipts')).toBe(servesBlockReceipts);
  });
});

describe('EvmMonitorAdapter.fetchWindow when a provider lists no logs without an address', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' });
  const DEPOSIT = `0x${'33'.repeat(20)}`;
  const TOKEN = `${BASE}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
  const watch: WatchSet = {
    mayContain: (address) => address.toLowerCase() === DEPOSIT,
    lookup: () => undefined,
    resolve: () => Promise.resolve({} as WatchedDeposit),
    isEmpty: () => false,
    all: () => [],
  };
  let node: EvmNode;

  async function readMovedAmounts(providers: readonly string[]): Promise<object | null> {
    const pool = node.pool(providers);
    const adapter = new EvmMonitorAdapter({ network: BASE, pool, registry: registry.client });
    const [frame] = await adapter.fetchWindow(100n, 100n, watch);
    if (!frame) return null;
    return {
      paid: frame.candidates.map(({ amount }) => amount),
      swept: frame.sweepFacts.map(({ merchantAmount }) => merchantAmount),
    };
  }

  beforeEach(() => {
    const chain = new DenseChain(BASE, {
      asset: TOKEN,
      deposit: DEPOSIT,
      depositBytes: new Uint8Array(20),
    });
    chain.addBlock(100, [
      { hash: `0x${'a1'.repeat(32)}`, paid: 5n },
      { hash: `0x${'b2'.repeat(32)}`, swept: 9n },
    ]);
    node = new EvmNode(chain);
    node.servesBlockReceipts = false;
    node.refusesOpenLogFilters = ({ provider }) => provider !== 'open';
  });

  it.each([[['refusing', 'open']], [['open', 'refusing']]])(
    'reads the sweeps from the one that does, given %j',
    async (providers) => {
      expect(await readMovedAmounts(providers)).toEqual({ paid: [5n], swept: [9n] });
    },
  );

  it('reads the payments without the sweeps when every provider refuses', async () => {
    expect(await readMovedAmounts(['refusing', 'another'])).toEqual({ paid: [5n], swept: [] });
  });

  it.each([[['refusing', 'open']], [['open', 'refusing']]])(
    'reads the payments from the one that refuses while the other has no logs of the block, given %j',
    async (providers) => {
      node.misses = ({ provider, method }) => provider === 'open' && method === 'eth_getLogs';
      expect(await readMovedAmounts(providers)).toEqual({ paid: [5n], swept: [] });
    },
  );
});
