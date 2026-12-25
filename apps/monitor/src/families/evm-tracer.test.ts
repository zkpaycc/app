import { RegistryProvider } from '@app/chain';
import { afterEach, describe, expect, it } from 'vitest';
import { startEvmNodes, type EvmNodes, type NodeAnswers } from '../../../../test/evm-nodes.js';
import { lookupOf, watchedPayment } from '../../../../test/payment-lookup.js';
import type { ScannedBlock } from './adapter.js';
import { createEvmAdapter } from './evm.js';

const BASE = 'eip155:8453';

describe('EvmTracer.traceBlock', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' }).client;
  const DEPOSIT = `0x${'33'.repeat(20)}`;
  const CONTRACT = `0x${'44'.repeat(20)}`;
  const BLOCK = { number: 100n, hash: `0x${'aa'.repeat(32)}` };
  const TX_HASHES = ['0xA1', '0xa2'];

  let nodes: EvmNodes;

  afterEach(() => {
    nodes.close();
  });

  const call = (value: string, change: object = {}): object => ({
    type: 'CALL',
    from: CONTRACT,
    to: DEPOSIT,
    value,
    ...change,
  });
  const traceOf = (calls: readonly object[], change: object = {}): object => ({
    result: call('0x1', { calls, ...change }),
  });
  const TRACES = [traceOf([call('0x5')]), traceOf([])];

  function nodeWith(traces: unknown): NodeAnswers {
    return {
      eth_getBlockByHash: {
        result: {
          number: '0x64',
          hash: BLOCK.hash,
          parentHash: `0x${'99'.repeat(32)}`,
          timestamp: '0x1',
          transactions: TX_HASHES,
        },
      },
      debug_traceBlockByHash: { result: traces },
    };
  }

  async function trace(...answers: readonly NodeAnswers[]): Promise<ScannedBlock> {
    return traceWith(await startEvmNodes(BASE, answers, () => ({ trace: true })));
  }

  async function traceWith(started: EvmNodes): Promise<ScannedBlock> {
    nodes = started;
    const { tracer } = createEvmAdapter({ network: BASE, pool: nodes.pool, registry });
    if (tracer === undefined) throw new Error('The adapter has no tracer');
    return tracer.traceBlock(BLOCK, lookupOf(watchedPayment(BASE, DEPOSIT)));
  }

  it('credits native coin that a contract sent, but not what the transaction itself did', async () => {
    const { header, candidates } = await trace(
      nodeWith([
        traceOf([call('0x5'), call('0x8', { type: 'DELEGATECALL', calls: [call('0x9')] })]),
        traceOf([call('0x7', { to: CONTRACT }), call('0x0')]),
      ]),
    );

    expect(header).toMatchObject({ ...BLOCK, parentNumber: 99n });
    expect(candidates).toMatchObject([
      {
        txHash: '0xa1',
        source: 'trace:0',
        amount: 5n,
        asset: `${BASE}/slip44:60`,
        method: 'trace',
      },
      { txHash: '0xa1', source: 'trace:1.0', amount: 9n, from: `${BASE}:${CONTRACT}` },
    ]);
  });

  it('credits nothing from a call or a transaction that failed', async () => {
    const failed = { error: 'execution reverted' };
    const { candidates } = await trace(
      nodeWith([
        traceOf([call('0x6', { ...failed, calls: [call('0x7')] })]),
        traceOf([call('0x5')], failed),
      ]),
    );

    expect(candidates).toEqual([]);
  });

  it.each([
    [
      'does not have the block yet',
      { eth_getBlockByHash: { result: null }, debug_traceBlockByHash: { error: { code: -32000 } } },
    ],
    ['cannot trace', { ...nodeWith([]), debug_traceBlockByHash: { error: { code: -32601 } } }],
    ['leaves out a transaction', nodeWith([TRACES[0]])],
    ['could not trace one of them', nodeWith([TRACES[0], { error: 'out of time' }])],
    [
      'mixes them up',
      nodeWith([
        { txHash: '0xa2', ...TRACES[0] },
        { txHash: '0xa1', ...TRACES[1] },
      ]),
    ],
  ] satisfies [string, NodeAnswers][])(
    'asks the next node when the first one %s',
    async (_, first) => {
      const { candidates } = await trace(first, nodeWith(TRACES));

      expect(candidates).toMatchObject([{ txHash: '0xa1', amount: 5n }]);
      expect(nodes.servers.map(({ batchSizes }) => batchSizes)).toEqual([[2], [2]]);
    },
  );

  it('asks only providers that can trace', async () => {
    const answers = [nodeWith(TRACES), nodeWith(TRACES)];
    const started = await startEvmNodes(BASE, answers, (node) => ({ trace: node > 0 }));

    expect((await traceWith(started)).candidates).toHaveLength(1);
    expect(nodes.servers[0]?.requests).toEqual([]);
  });

  it('tells which transaction has no trace', async () => {
    await expect(trace(nodeWith([TRACES[0], {}]))).rejects.toThrow('0xa2 has no trace');
  });

  it('tells when no node has the block', async () => {
    await expect(trace({ ...nodeWith(null) })).rejects.toThrow(
      'No node of eip155:8453 has a trace of block 100',
    );
  });

  it('is left out when no provider can trace', async () => {
    nodes = await startEvmNodes(BASE, [nodeWith(TRACES)]);

    expect(createEvmAdapter({ network: BASE, pool: nodes.pool, registry })).not.toHaveProperty(
      'tracer',
    );
  });
});
