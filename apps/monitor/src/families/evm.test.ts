import { RegistryProvider, RpcProviderPool, type ProviderEntry } from '@app/chain';
import { createLogger } from '@app/domain';
import { encodeAbiParameters, pad, toEventSelector, type Hex } from 'viem';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { lookupOf, watchedPayment } from '../../../../test/payment-lookup.js';
import type { FinalityProver, ScannedBlock } from './adapter.js';
import { ERC20_TRANSFER_TOPIC, type RpcLog } from './evm-logs.js';
import { createEvmAdapter } from './evm.js';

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

describe('EvmFinality.finalBlockHash', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' });
  let answers: Record<string, object>;
  let backupAnswers: Record<string, object>;
  let requests: RpcCall[][];
  let finality: FinalityProver;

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
    finality = createEvmAdapter({ network: ETHEREUM, pool, registry: registry.client }).finality;
  });

  it('asks one node for the block and its final head at once', async () => {
    expect(await finality.finalBlockHash(100n)).toBe('0xabc100');
    expect(requests).toHaveLength(1);
  });

  describe('under another finality policy', () => {
    function readUnder(policy: object | undefined): Promise<string | null> {
      const network = registry.client.getNetwork(ETHEREUM);
      vi.spyOn(registry.client, 'getNetwork').mockReturnValue(
        network && policy && { ...network, finality: { ...network.finality, ...policy } },
      );
      return finality.finalBlockHash(100n);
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
    expect(await finality.finalBlockHash(100n)).toBe('0xabc100');
  });

  it('takes the block the final head is built on, whatever a node says about the height', async () => {
    answers['finalized'] = { result: header(103) };
    answers['0x64'] = { result: { ...header(100), hash: '0xdead' } };
    answers['0x65'] = { result: header(101) };
    answers['0x66'] = { result: header(102) };
    expect(await finality.finalBlockHash(100n)).toBe('0xabc100');
  });

  it.each([
    ['belongs to another fork', { result: { ...header(102), hash: '0xdead' } }],
    ['is missing', { result: null }],
  ])('throws when a block between the height and the final head %s', async (_, answer) => {
    answers['finalized'] = { result: header(103) };
    answers['0x65'] = { result: header(101) };
    answers['0x66'] = answer;
    await expect(finality.finalBlockHash(100n)).rejects.toThrow();
  });

  it('takes the word of a node for a height further below the final head than a reorg reaches', async () => {
    answers['finalized'] = { result: header(165) };
    expect(await finality.finalBlockHash(100n)).toBe('0xabc100');
    expect(requests).toHaveLength(1);
  });

  it('does not combine the answers of two nodes', async () => {
    backupAnswers = { finalized: { result: header(100) } };
    answers['finalized'] = { result: header(99) };
    await expect(finality.finalBlockHash(100n)).rejects.toThrow();
  });

  it.each([
    ['its final head is lower', { finalized: { result: header(99) } }],
    ['it does not have the block', { '0x64': { result: null } }],
    ['it cannot tell what is final', { finalized: { error: { code: -39001, message: 'Unknown block' } } }],
  ])('throws when %s', async (_, change) => {
    Object.assign(answers, change);
    await expect(finality.finalBlockHash(100n)).rejects.toThrow('Invalid RPC response');
  });
});

describe('EvmScanner.readBlock', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' }).client;
  const DEPOSIT = `0x${'33'.repeat(20)}`;
  const PAYER = `0x${'12'.repeat(20)}`;
  const TOKEN = `0x${'44'.repeat(20)}`;
  const HASH = `0x${'aa'.repeat(32)}`;
  const NATIVE = `${BASE}/slip44:60`;
  const payment = watchedPayment(BASE, DEPOSIT);

  interface Transaction {
    readonly hash: string;
    readonly to?: string;
    readonly value?: string;
    readonly status?: string;
    readonly logs?: readonly RpcLog[];
  }
  type Answers = Record<string, object | null>;

  let answers: Record<string, Answers>;
  let asked: string[];
  let warnings: object[];

  beforeEach(() => {
    asked = [];
    warnings = [];
  });

  const transferLog = (to: string, amount: bigint, address = TOKEN): RpcLog => ({
    address,
    topics: [ERC20_TRANSFER_TOPIC, pad(PAYER as Hex), pad(to as Hex)],
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
  });

  function blockOf(transactions: readonly Transaction[], blockHash = HASH): Answers {
    return {
      eth_getBlockByNumber: {
        number: '0x64',
        hash: HASH,
        parentHash: `0x${'99'.repeat(32)}`,
        timestamp: '0x1',
        transactions: transactions.map(({ hash, to = TOKEN, value = '0x0' }) => ({
          hash,
          from: PAYER,
          to,
          value,
        })),
      },
      eth_getBlockReceipts: transactions.map(({ hash, status = '0x1', logs = [] }) => ({
        transactionHash: hash,
        blockHash,
        from: PAYER,
        status,
        logs,
      })),
    };
  }

  function read(nodes: Record<string, Answers>, enableTraces = false): Promise<ScannedBlock> {
    answers = nodes;
    const pool = new RpcProviderPool({
      network: BASE,
      jitterMs: 0,
      providers: Object.keys(nodes).map((name) => ({
        name,
        url: `https://${name}.example.com`,
        capabilities: { trace: true, archive: false, maxLogRange: 1, maxOrList: 1 },
      })),
      fetchFn: (input, init) => {
        const node = answers[new URL(input as string).hostname.split('.')[0] ?? ''] ?? {};
        const answer = ({ id, method }: RpcCall): object => {
          asked.push(method);
          const result = node[method];
          return result === undefined
            ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'method not found' } }
            : { jsonrpc: '2.0', id, result };
        };
        const calls = JSON.parse(init?.body as string) as RpcCall | RpcCall[];
        return Promise.resolve(
          Response.json(Array.isArray(calls) ? calls.map(answer) : answer(calls)),
        );
      },
    });
    const sink = (line: string): void => {
      warnings.push(JSON.parse(line) as object);
    };
    const logger = createLogger('test', { sink });
    const { scanner } = createEvmAdapter({ network: BASE, pool, registry, enableTraces, logger });
    return scanner.readBlock(100n, lookupOf(payment));
  }

  it('reads token and native payments, with log positions counted inside their transaction', async () => {
    const { header, candidates } = await read({
      node: blockOf([
        { hash: '0xA1', logs: [transferLog(PAYER, 1n), transferLog(DEPOSIT, 5n)] },
        { hash: '0xa2', logs: [transferLog(DEPOSIT, 6n)] },
        { hash: '0xa3', to: DEPOSIT, value: '0x7' },
      ]),
    });

    expect(header).toMatchObject({ number: 100n, parentNumber: 99n, hash: HASH });
    expect(candidates).toMatchObject([
      { txHash: '0xa1', source: 'log:1', amount: 5n, asset: `${BASE}/erc20:${TOKEN}`, payment },
      { txHash: '0xa2', source: 'log:0', amount: 6n },
      { txHash: '0xa3', source: 'tx', amount: 7n, asset: NATIVE, from: `${BASE}:${PAYER}` },
    ]);
    expect(asked).toEqual(['eth_getBlockByNumber', 'eth_getBlockReceipts']);
  });

  it('reads sweeps and held payouts of a deposit, and ignores them from another contract', async () => {
    const topicOf = (event: string): string => toEventSelector(event);
    const swept = (address: string): RpcLog => ({
      address,
      topics: [
        topicOf('Swept(address,address,uint256,uint256,bool)'),
        pad(TOKEN as Hex),
        pad(PAYER as Hex),
      ],
      data: encodeAbiParameters(
        [{ type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }],
        [995n, 5n, true],
      ),
    });
    const deferred: RpcLog = {
      address: DEPOSIT,
      topics: [topicOf('PayoutDeferred(address,uint256)'), pad('0x00')],
      data: encodeAbiParameters([{ type: 'uint256' }], [9n]),
    };

    const { sweepFacts } = await read({
      node: blockOf([{ hash: '0xa1', logs: [swept(PAYER), swept(DEPOSIT), deferred] }]),
    });

    expect(sweepFacts).toMatchObject([
      {
        source: 'log:1',
        kind: 'swept',
        asset: `${BASE}/erc20:${TOKEN}`,
        merchantAmount: 995n,
        feeAmount: 5n,
        feeTo: 'treasury',
      },
      { source: 'log:2', kind: 'deferred', asset: NATIVE, merchantAmount: 9n, feeAmount: 0n },
    ]);
  });

  it('credits nothing from a failed transaction, whatever its logs say', async () => {
    const { candidates } = await read({
      node: blockOf([
        { hash: '0xa1', to: DEPOSIT, value: '0x7', status: '0x0', logs: [transferLog(DEPOSIT, 5n)] },
      ]),
    });
    expect(candidates).toEqual([]);
  });

  it.each([
    ['of another fork', blockOf([{ hash: '0xa1' }], `0x${'bb'.repeat(32)}`)],
    [
      'that leave out a transaction',
      { ...blockOf([{ hash: '0xa1' }]), eth_getBlockReceipts: [] },
    ],
  ])('refuses receipts %s', async (_, node) => {
    await expect(read({ node })).rejects.toThrow('do not fit');
  });

  it.each([
    ['does not have the block yet', { eth_getBlockByNumber: null, eth_getBlockReceipts: null }],
    ['serves no receipts', { eth_getBlockByNumber: {} }],
  ])('asks the next node when the first one %s', async (_, first) => {
    const { candidates } = await read({
      first,
      second: blockOf([{ hash: '0xa1', logs: [transferLog(DEPOSIT, 5n)] }]),
    });
    expect(candidates).toHaveLength(1);
  });

  it('refuses a block no node has', async () => {
    const node = { eth_getBlockByNumber: null, eth_getBlockReceipts: null };
    await expect(read({ node })).rejects.toThrow('has block 100');
  });

  describe('with traces', () => {
    const block = blockOf([{ hash: '0xa1' }, { hash: '0xa2', status: '0x0' }]);
    const call = (value: string, change: object = {}): object => ({
      type: 'CALL',
      from: TOKEN,
      to: DEPOSIT,
      value,
      ...change,
    });

    it('credits native coin that a contract sent, unless the call or transaction failed', async () => {
      const calls = [
        call('0x5'),
        call('0x6', { error: 'reverted', calls: [call('0x7')] }),
        call('0x8', { type: 'DELEGATECALL', calls: [call('0x9')] }),
      ];
      const debug_traceBlockByHash = [{ result: { calls } }, { result: { calls } }];

      const { candidates } = await read({ node: { ...block, debug_traceBlockByHash } }, true);

      expect(candidates).toMatchObject([
        { txHash: '0xa1', source: 'trace:0', amount: 5n, asset: NATIVE, method: 'trace' },
        { txHash: '0xa1', source: 'trace:2.0', amount: 9n },
      ]);
    });

    it.each([
      ['no node serves them', block],
      ['one is missing', { ...block, debug_traceBlockByHash: [{ result: {} }] }],
    ])('returns the block without them, to be read again, when %s', async (_, node) => {
      expect(await read({ node }, true)).toMatchObject({
        header: { hash: HASH },
        mayMissPayments: true,
      });
      expect(warnings).toMatchObject([{ message: 'monitor_trace_unread', block: '100' }]);
    });
  });
});
