import { RegistryProvider, RpcProviderPool } from '@app/chain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../../test/json-rpc-server.js';
import { providerAt } from '../../../../../test/provider-at.js';
import type { FinalityProver } from '../../core/adapter.js';
import { KnownHeaders } from '../../core/known-headers.js';
import { EvmFinality } from './evm-finality.js';

const BSC = 'eip155:56';
const ETHEREUM = 'eip155:1';
const HEADERS_PER_ROUND = 1_200;

interface Block {
  readonly number: string;
  readonly hash: string;
  readonly parentHash: string;
  readonly timestamp: string;
}

function blockAt(height: bigint, change: Partial<Block> = {}): Block {
  return {
    number: `0x${height.toString(16)}`,
    hash: hashAt(height),
    parentHash: hashAt(height - 1n),
    timestamp: '0x1',
    ...change,
  };
}

function hashAt(height: bigint): string {
  return `0xa${height.toString(16)}`;
}

describe('EvmFinality', () => {
  const registry = new RegistryProvider().client;
  let node: JsonRpcTestServer;
  let backup: JsonRpcTestServer;
  let known: KnownHeaders;
  let finality: FinalityProver;

  beforeEach(async () => {
    [node, backup] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
    known = new KnownHeaders();
    finality = new EvmFinality(
      BSC,
      new RpcProviderPool({
        network: BSC,
        providers: [providerAt(node.url), providerAt(backup.url, { name: 'backup' })],
      }),
      registry,
    );
  });

  afterEach(() => {
    vi.restoreAllMocks();
    node.close();
    backup.close();
  });

  function serve(
    server: JsonRpcTestServer,
    finalHead: bigint,
    changes: Readonly<Record<string, Partial<Block> | null>> = {},
  ): void {
    server.answers = {
      eth_getBlockByNumber: (tag: string) => {
        const height = tag.startsWith('0x') ? BigInt(tag) : finalHead;
        const change = changes[height.toString(10)];
        return { result: change === null ? null : blockAt(height, change) };
      },
    };
  }

  function remember(from: bigint, to: bigint): void {
    for (let number = from; number <= to; number += 1n) {
      known.remember({
        number,
        hash: hashAt(number),
        parentNumber: number - 1n,
        parentHash: hashAt(number - 1n),
        time: new Date(0),
      });
    }
  }

  const askedHeights = (): string[] =>
    node.requests.map(({ params }) => params[0] as string).filter((tag) => tag.startsWith('0x'));

  it('tells how far the chain is final', async () => {
    serve(node, 100n);
    expect((await finality.readFinalChain(1n, known)).height).toBe(100n);
  });

  it('asks the next node when the final head of the first one is lower than wanted', async () => {
    serve(node, 99n);
    serve(backup, 100n);
    expect((await finality.readFinalChain(100n, known)).height).toBe(100n);
  });

  it.each([
    { heads: [null, 90n], highest: 90n },
    { heads: [90n, null], highest: 90n },
    { heads: [90n, 95n], highest: 95n },
  ])('takes $highest when the nodes have $heads and 100 is wanted', async ({ heads, highest }) => {
    [node, backup].forEach((server, index) => {
      serve(server, heads[index] ?? 0n, heads[index] === null ? { 0: null } : {});
    });

    expect((await finality.readFinalChain(100n, known)).height).toBe(highest);
  });

  it('throws when no node can tell what is final', async () => {
    node.answers = { eth_getBlockByNumber: { result: null } };
    backup.answers = node.answers;
    await expect(finality.readFinalChain(1n, known)).rejects.toThrow('"finalized" block');
  });

  it.each([1n, 65n, 500n])(
    'follows the parent hashes to a block %i below the final head, whatever a node says about it',
    async (distance) => {
      serve(node, 1_000n, { [String(1_000n - distance)]: { hash: '0xdead' } });
      const chain = await finality.readFinalChain(1n, known);

      expect(await chain.hashAt(1_000n - distance)).toBe(hashAt(1_000n - distance));
    },
  );

  it('asks for the final head alone when the monitor read the blocks below it', async () => {
    serve(node, 1_000n);
    remember(1n, 1_010n);
    const chain = await finality.readFinalChain(1n, known);

    expect(await chain.hashAt(1n)).toBe(hashAt(1n));
    expect(node.requests).toHaveLength(1);
  });

  it('asks for the blocks that the monitor missed, and for no others', async () => {
    serve(node, 100n);
    remember(1n, 50n);
    remember(53n, 100n);
    const chain = await finality.readFinalChain(1n, known);

    expect(await chain.hashAt(40n)).toBe(hashAt(40n));
    expect(askedHeights()).toEqual(['0x34', '0x33']);
  });

  it('does not trust a block that the monitor read before a reorg replaced it', async () => {
    serve(node, 100n);
    remember(1n, 100n);
    known.remember({
      number: 60n,
      hash: '0xdead',
      parentNumber: 59n,
      parentHash: '0xbeef',
      time: new Date(0),
    });
    const chain = await finality.readFinalChain(1n, known);

    expect(await chain.hashAt(59n)).toBe(hashAt(59n));
  });

  it('proves many blocks with the requests of the lowest one', async () => {
    serve(node, 100n);
    const chain = await finality.readFinalChain(1n, known);
    const heights = Array.from({ length: 60 }, (_, index) => 99n - BigInt(index));

    expect(await Promise.all(heights.map((height) => chain.hashAt(height)))).toEqual(
      heights.map(hashAt),
    );
    expect(askedHeights()).toHaveLength(59);
  });

  it('is right for heights in any order', async () => {
    serve(node, 100n);
    const chain = await finality.readFinalChain(1n, known);

    expect(await chain.hashAt(50n)).toBe(hashAt(50n));
    expect(await chain.hashAt(80n)).toBe(hashAt(80n));
  });

  it('does not go the same way again in the next rounds', async () => {
    const askedPerRound: number[] = [];
    for (const finalHead of [100n, 100n, 110n]) {
      node.requests.length = 0;
      serve(node, finalHead);
      const chain = await finality.readFinalChain(1n, known);
      expect(await chain.hashAt(10n)).toBe(hashAt(10n));
      askedPerRound.push(askedHeights().length);
    }
    expect(askedPerRound).toEqual([89, 0, 24]);
  });

  it('spreads a long way down over several rounds, and proves what it passes', async () => {
    const depth = BigInt(HEADERS_PER_ROUND) * 2n + 100n;
    serve(node, 10_000n);
    const round = async (): Promise<PromiseSettledResult<string | null>[]> => {
      const chain = await finality.readFinalChain(1n, known);
      return Promise.allSettled([chain.hashAt(9_990n), chain.hashAt(10_000n - depth)]);
    };

    const rounds = [await round(), await round(), await round()];

    expect(rounds.map(([near, deep]) => [near?.status, deep?.status])).toEqual([
      ['fulfilled', 'rejected'],
      ['fulfilled', 'rejected'],
      ['fulfilled', 'fulfilled'],
    ]);
    expect(rounds[2]?.[1]).toMatchObject({ value: hashAt(10_000n - depth) });
  });

  it('goes on from the lowest block that an earlier round came to', async () => {
    const deep = 7_000n;
    for (const finalHead of [10_000n, 10_010n]) {
      serve(node, finalHead);
      const chain = await finality.readFinalChain(1n, known);
      await expect(chain.hashAt(deep)).rejects.toThrow('blocks are left');
    }
    serve(node, 10_020n);
    const chain = await finality.readFinalChain(1n, known);

    expect(await chain.hashAt(9_500n)).toBe(hashAt(9_500n));
    expect(await chain.hashAt(deep)).toBe(hashAt(deep));
  });

  describe.each([
    ['belongs to another fork', { '98': { hash: '0xdead' } }],
    ['names another parent', { '98': { parentHash: '0xdead' } }],
    ['is missing', { '98': null }],
  ])('when a block on the way down %s', (_, changes) => {
    it('asks the next node', async () => {
      serve(node, 100n, changes);
      serve(backup, 100n);
      const chain = await finality.readFinalChain(1n, known);

      expect(await chain.hashAt(90n)).toBe(hashAt(90n));
    });

    it('proves only what is above it when the other nodes say the same', async () => {
      serve(node, 100n, changes);
      serve(backup, 100n, changes);
      const chain = await finality.readFinalChain(1n, known);

      const [above, below] = await Promise.allSettled([chain.hashAt(99n), chain.hashAt(90n)]);

      expect(above).toMatchObject({ value: hashAt(99n) });
      expect(below).toMatchObject({ status: 'rejected' });
    });
  });

  describe('under another finality policy', () => {
    function useFinality(policy: object | undefined): void {
      const network = registry.getNetwork(BSC);
      vi.spyOn(registry, 'getNetwork').mockReturnValue(
        network && policy && { ...network, finality: { ...network.finality, ...policy } },
      );
    }

    it('counts a confirmation depth from the newest block', async () => {
      useFinality({ kind: 'depth', value: 15 });
      serve(node, 115n);

      const chain = await finality.readFinalChain(1n, known);

      expect(chain.height).toBe(100n);
      expect(await chain.hashAt(100n)).toBe(hashAt(100n));
      expect(node.requests[0]?.params[0]).toBe('latest');
    });

    it('returns -1n when head is below confirmation depth', async () => {
      useFinality({ kind: 'depth', value: 100 });
      serve(node, 50n);

      const chain = await finality.readFinalChain(0n, known);

      expect(chain.height).toBe(-1n);
    });

    it('uses depth 6 on Ethereum mainnet by default', async () => {
      const ethFinality = new EvmFinality(
        ETHEREUM,
        new RpcProviderPool({ network: ETHEREUM, providers: [providerAt(node.url)] }),
        registry,
      );
      serve(node, 106n);

      const chain = await ethFinality.readFinalChain(1n, known);

      expect(chain.height).toBe(100n);
      expect(node.requests[0]?.params[0]).toBe('latest');
    });

    it.each([undefined, { kind: 'TBD', value: null }])('throws under %o', async (policy) => {
      useFinality(policy);
      await expect(finality.readFinalChain(1n, known)).rejects.toThrow('No finality policy');
    });
  });
});
