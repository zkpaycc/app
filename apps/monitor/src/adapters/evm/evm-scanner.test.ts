import { RegistryProvider, type ProviderEntry } from '@app/chain';
import { encodeAbiParameters, pad, toEventSelector, type Hex } from 'viem';
import { afterEach, describe, expect, it } from 'vitest';
import { startEvmNodes, type EvmNodes, type NodeAnswers } from '../../../../../test/evm-nodes.js';
import type { BlockData } from '../../core/adapter.js';
import { createEvmAdapter } from './evm-adapter.js';
import { ERC20_TRANSFER_TOPIC, type RpcLog } from './evm-logs.js';

const BASE = 'eip155:8453';
/** The registry names a height here from which logs show every transfer of native coin. */
const SEPOLIA = 'eip155:11155111';

describe('EvmScanner.readBlock', () => {
  const registry = new RegistryProvider().client;
  const DEPOSIT = `0x${'33'.repeat(20)}`;
  const PAYER: Hex = `0x${'12'.repeat(20)}`;
  const TOKEN = `0x${'44'.repeat(20)}`;
  const HASH = `0x${'aa'.repeat(32)}`;
  const HASH_ON_OTHER_FORK = `0x${'bb'.repeat(32)}`;
  const NATIVE = `${BASE}/slip44:60`;
  const NO_BLOCK: NodeAnswers = {
    eth_getBlockByNumber: { result: null },
    eth_getBlockReceipts: { result: null },
  };

  interface Transaction {
    readonly hash: string;
    readonly to?: string;
    readonly value?: string;
    readonly status?: string;
    readonly logs?: readonly RpcLog[];
  }

  interface ReadOptions {
    readonly network?: string;
    readonly height?: bigint;
    readonly hash?: string;
    readonly capabilitiesOf?: Parameters<typeof startEvmNodes>[2];
  }

  let nodes: EvmNodes;

  afterEach(() => {
    nodes.close();
  });

  const transferLog = (to: string, amount: bigint, address = TOKEN): RpcLog => ({
    address,
    topics: [ERC20_TRANSFER_TOPIC, pad(PAYER), pad(to as Hex)],
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
  });
  const PAID = { hash: '0xa1', logs: [transferLog(DEPOSIT, 5n)] };

  function listReceipts(transactions: readonly Transaction[], blockHash = HASH): object[] {
    return transactions.map(({ hash, status = '0x1', logs = [] }) => ({
      transactionHash: hash,
      blockHash,
      from: PAYER,
      status,
      logs,
    }));
  }

  function nodeWith(transactions: readonly Transaction[], height = 100n): NodeAnswers {
    const block = {
      number: `0x${height.toString(16)}`,
      hash: HASH,
      parentHash: `0x${'99'.repeat(32)}`,
      timestamp: '0x1',
      transactions: transactions.map(({ hash, to = TOKEN, value = '0x0' }) => ({
        hash,
        from: PAYER,
        to,
        value,
      })),
    };
    return {
      eth_getBlockByNumber: { result: block },
      eth_getBlockByHash: (hash: string) => ({ result: hash === HASH ? block : null }),
      eth_getBlockReceipts: { result: listReceipts(transactions) },
    };
  }

  async function read(
    answers: readonly NodeAnswers[],
    { network = BASE, height = 100n, hash, capabilitiesOf }: ReadOptions = {},
  ): Promise<BlockData> {
    nodes = await startEvmNodes(network, answers, capabilitiesOf);
    const { scanner } = createEvmAdapter({ network, pool: nodes.pool, registry });
    return scanner.readBlock(height, hash);
  }

  it('reads token and native transfers, with log positions counted inside their transaction', async () => {
    const { header, transfers } = await read([
      nodeWith([
        { hash: '0xA1', logs: [transferLog(PAYER, 1n), transferLog(DEPOSIT, 5n)] },
        { hash: '0xa2', logs: [transferLog(DEPOSIT, 6n)] },
        { hash: '0xa3', to: DEPOSIT, value: '0x7' },
      ]),
    ]);

    expect(header).toMatchObject({ number: 100n, parentNumber: 99n, hash: HASH });
    expect(transfers).toMatchObject([
      { txHash: '0xa1', source: 'log:0', to: PAYER.toLowerCase(), amount: 1n },
      { txHash: '0xa1', source: 'log:1', to: DEPOSIT, amount: 5n, asset: `${BASE}/erc20:${TOKEN}` },
      { txHash: '0xa2', source: 'log:0', to: DEPOSIT, amount: 6n },
      { txHash: '0xa3', source: 'tx', to: DEPOSIT, amount: 7n, asset: NATIVE, from: `${BASE}:${PAYER}` },
    ]);
    expect(nodes.servers[0]?.batchSizes).toEqual([2]);
  });

  it('reads factory-emitted sweeps, held payouts, and direct Received events, ignoring spoofed emitters', async () => {
    const FACTORY = registry.getSchemeDeployment(BASE, 'eip155/1')?.anchor ?? `0x${'55'.repeat(20)}`;
    const topicOf = (event: string): string => toEventSelector(event);
    const received = (address: string, asset: string, amount: bigint): RpcLog => ({
      address,
      topics: [
        topicOf('Received(address,address,address,uint256)'),
        pad(DEPOSIT as Hex),
        pad(PAYER),
        pad(asset as Hex),
      ],
      data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    });
    const swept = (address: string, depositAddr: string): RpcLog => ({
      address,
      topics: [
        topicOf('Swept(address,address,address,bytes32,uint256,uint256,bool)'),
        pad(depositAddr as Hex),
        pad(TOKEN as Hex),
        pad(PAYER),
      ],
      data: encodeAbiParameters(
        [{ type: 'bytes32' }, { type: 'uint256' }, { type: 'uint256' }, { type: 'bool' }],
        [`0x${'11'.repeat(32)}`, 995n, 5n, true],
      ),
    });
    const deferred = (address: string, depositAddr: string): RpcLog => ({
      address,
      topics: [
        topicOf('PayoutDeferred(address,address,uint256)'),
        pad(depositAddr as Hex),
        pad(`0x${'00'.repeat(20)}`),
      ],
      data: encodeAbiParameters([{ type: 'uint256' }], [9n]),
    });

    const { transfers, settlements } = await read([
      nodeWith([
        {
          hash: '0xa1',
          logs: [
            received(PAYER, `0x${'00'.repeat(20)}`, 1000n),
            received(FACTORY, `0x${'00'.repeat(20)}`, 1000n),
            swept(PAYER, DEPOSIT),
            swept(FACTORY, DEPOSIT),
            deferred(FACTORY, DEPOSIT),
          ],
        },
      ]),
    ]);

    expect(transfers).toMatchObject([
      {
        txHash: '0xa1',
        source: 'log:1',
        to: DEPOSIT,
        amount: 1000n,
        asset: NATIVE,
        method: 'log',
      },
    ]);
    expect(settlements).toMatchObject([
      {
        address: DEPOSIT,
        source: 'log:3',
        kind: 'settled',
        asset: `${BASE}/erc20:${TOKEN}`,
        payoutAmount: 995n,
        feeAmount: 5n,
        feeTo: 'treasury',
      },
      {
        address: DEPOSIT,
        source: 'log:4',
        kind: 'deferred',
        asset: NATIVE,
        payoutAmount: 9n,
        feeAmount: 0n,
      },
    ]);
  });

  it.each([
    ['a failed transaction', { ...PAID, to: DEPOSIT, value: '0x7', status: '0x0' }],
    ['a call that sends nothing', { hash: '0xa1', to: DEPOSIT, value: '0x0' }],
    ['a token transfer of nothing', { hash: '0xa1', logs: [transferLog(DEPOSIT, 0n)] }],
    [
      'the transfer of an NFT',
      {
        hash: '0xa1',
        logs: [
          {
            address: TOKEN,
            topics: [ERC20_TRANSFER_TOPIC, pad(PAYER), pad(DEPOSIT as Hex), pad('0x05')],
            data: '0x',
          },
        ],
      },
    ],
  ] satisfies [string, Transaction][])('credits nothing from %s', async (_, transaction) => {
    expect((await read([nodeWith([transaction])])).transfers).toEqual([]);
  });

  describe('where logs show every transfer of native coin', () => {
    const SYSTEM = '0xfffffffffffffffffffffffffffffffffffffffe';
    const ACTIVE_FROM = 11_856_337n;
    const paid = {
      hash: '0xa1',
      to: DEPOSIT,
      value: '0x7',
      logs: [transferLog(DEPOSIT, 7n, SYSTEM)],
    };

    it.each([
      ['knows the height', ACTIVE_FROM],
      ['does not know the height yet', ACTIVE_FROM - 1n],
    ])('credits it once, from its log, when the registry %s', async (_, height) => {
      const { transfers } = await read([nodeWith([paid], height)], { network: SEPOLIA, height });

      expect(transfers).toMatchObject([
        { source: 'log:0', to: DEPOSIT, amount: 7n, asset: `${SEPOLIA}/slip44:60`, method: 'eip7708' },
      ]);
    });

    it('needs neither the transactions nor a trace from the height that the registry names', async () => {
      const block = await read([nodeWith([], ACTIVE_FROM)], {
        network: SEPOLIA,
        height: ACTIVE_FROM,
      });

      expect(nodes.servers[0]?.requests[0]?.params).toEqual(['0xb4e9d1', false]);
      expect(block.needsTrace).toBe(false);
    });

    it.each([
      ['no trace of a block with such a log', [paid], false],
      ['a trace of a block without one', [{ ...paid, logs: [] }], true],
    ])('needs %s below that height', async (_, transactions, needsTrace) => {
      const height = ACTIVE_FROM - 1n;
      const block = await read([nodeWith(transactions, height)], { network: SEPOLIA, height });

      expect(block.needsTrace).toBe(needsTrace);
    });
  });

  it.each([
    ['does not have the block yet', NO_BLOCK],
    [
      'has the block, but not its receipts yet',
      { ...nodeWith([PAID]), eth_getBlockReceipts: { result: null } },
    ],
    [
      'serves no receipts',
      { ...nodeWith([PAID]), eth_getBlockReceipts: { error: { code: -32601 } } },
    ],
    [
      'has receipts of another fork',
      {
        ...nodeWith([PAID]),
        eth_getBlockReceipts: { result: listReceipts([PAID], HASH_ON_OTHER_FORK) },
      },
    ],
    ['leaves out a receipt', { ...nodeWith([PAID]), eth_getBlockReceipts: { result: [] } }],
    ['answers with the block of another height', nodeWith([PAID], 99n)],
  ] satisfies [string, NodeAnswers][])(
    'asks the next node when the first one %s',
    async (_, first) => {
      const { transfers } = await read([first, nodeWith([PAID])]);

      expect(transfers).toHaveLength(1);
      expect(nodes.servers.map(({ batchSizes }) => batchSizes)).toEqual([[2], [2]]);
    },
  );

  it('never asks a provider that is known to serve no receipts', async () => {
    const capabilitiesOf = (node: number): ProviderEntry['capabilities'] => ({
      trace: false,
      blockReceipts: node > 0,
    });

    const { transfers } = await read([nodeWith([PAID]), nodeWith([PAID])], { capabilitiesOf });

    expect(transfers).toHaveLength(1);
    expect(nodes.servers[0]?.requests).toEqual([]);
  });

  it('reads the wanted block from a node that counts another one at its height', async () => {
    const node = { ...nodeWith([PAID]), eth_getBlockByNumber: { result: null } };

    expect((await read([node], { hash: HASH })).transfers).toHaveLength(1);
  });

  it('asks the next node when the first one is still on another fork than the wanted block', async () => {
    const onOtherFork: NodeAnswers = {
      ...nodeWith([]),
      eth_getBlockByHash: { result: null },
      eth_getBlockReceipts: { error: { code: -32000, message: 'block not found' } },
    };

    const { header, transfers } = await read([onOtherFork, nodeWith([PAID])], { hash: HASH });

    expect(header.hash).toBe(HASH);
    expect(transfers).toHaveLength(1);
  });

  it('tells when no node has the block', async () => {
    await expect(read([NO_BLOCK])).rejects.toThrow('No node of eip155:8453 has block 100');
  });

  it('tells what a node says that refuses', async () => {
    const error = { code: -32001, message: 'your plan does not include it' };
    const refusing = { eth_getBlockByNumber: { error }, eth_getBlockReceipts: { error } };

    await expect(read([refusing])).rejects.toThrow('your plan does not include it');
  });
});
