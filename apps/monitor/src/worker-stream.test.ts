import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import type { StructuredLogger } from '@app/domain';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  BlockHeader,
  BlockRef,
  BlockStream,
  FamilyAdapter,
  ScannedBlock,
  StreamedBlock,
} from './families/adapter.js';
import { WatchSetManager } from './store.js';
import { BlockFollowerWorker } from './worker.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const WAIT = { timeout: 15_000 };

type Connection = (stream: BlockStream) => Promise<void>;

async function untilAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise((resolve) => {
    signal.addEventListener('abort', resolve, { once: true });
  });
}

/** A chain whose polled tip and streams are scripted apart from each other. */
class StreamingChain implements FamilyAdapter {
  readonly family = 'eip155';
  readonly network = 'eip155:10';
  readonly mode = 'block_follower' as const;
  readonly streamIsFinalized = false;
  readonly resumedAfter: (bigint | undefined)[] = [];
  readonly openedAt: number[] = [];
  readonly polledHeights: bigint[] = [];
  /** The head each poll was told to expect at least. */
  readonly expectedTips: (bigint | undefined)[] = [];
  /** What each stream does in turn. Later ones stay open and silent. */
  connections: Connection[] = [];
  polledTip = 100n;
  isPollingDown = false;
  /** Blocks from this height on have other hashes than before. */
  forkedFrom: bigint | undefined;

  readonly finalBlockHash = (height: bigint): Promise<string> =>
    Promise.resolve(this.hashOf(height));

  tip(expected?: bigint): Promise<BlockRef> {
    this.expectedTips.push(expected);
    if (this.isPollingDown) return Promise.reject(new Error('polling is down'));
    return Promise.resolve({ number: this.polledTip, hash: this.hashOf(this.polledTip) });
  }

  finalHead(): Promise<BlockRef> {
    return Promise.resolve({ number: 100n, hash: this.hashOf(100n) });
  }

  block(ref: bigint | BlockRef): Promise<BlockHeader> {
    if (this.isPollingDown) return Promise.reject(new Error('polling is down'));
    const height = typeof ref === 'bigint' ? ref : ref.number;
    this.polledHeights.push(height);
    return Promise.resolve(this.header(height));
  }

  scan(): Promise<[]> {
    return Promise.resolve([]);
  }

  async streamBlocks(stream: BlockStream): Promise<void> {
    const connection = this.connections[this.resumedAfter.length];
    this.openedAt.push(Date.now());
    this.resumedAfter.push(await stream.resumeAfter());
    if (connection === undefined) await untilAborted(stream.signal);
    else await connection(stream);
  }

  frame(height: bigint): ScannedBlock {
    return { header: this.header(height), candidates: [], sweepFacts: [] };
  }

  frameWithGaps(height: bigint): StreamedBlock {
    return { ...this.frame(height), mayMissPayments: true };
  }

  private header(height: bigint): BlockHeader {
    return {
      number: height,
      hash: this.hashOf(height),
      parentHash: this.hashOf(height - 1n),
      time: new Date(0),
    };
  }

  private hashOf(height: bigint): string {
    const isForked = this.forkedFrom !== undefined && height >= this.forkedFrom;
    return `0x${isForked ? 'f' : '0'}${height.toString(16).padStart(63, '0')}`;
  }
}

describe('BlockFollowerWorker following a stream', () => {
  let dataSource: DataSource;
  let redis: Redis;
  let chain: StreamingChain;
  let worker: BlockFollowerWorker;
  const warn = vi.fn();

  beforeEach(async () => {
    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();
    await dataSource.query('TRUNCATE monitor_cursors');
    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await redis.flushdb();
    warn.mockClear();
    chain = new StreamingChain();
    worker = newWorker(chain, 'stream-test');
  });

  afterEach(async () => {
    vi.useRealTimers();
    await worker.stop();
    await redis.quit();
    await dataSource.destroy();
  });

  function newWorker(adapter: FamilyAdapter, holderId: string): BlockFollowerWorker {
    const logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
    return new BlockFollowerWorker({
      adapter,
      dataSource,
      redis,
      watch: new WatchSetManager({
        dataSource,
        family: adapter.family,
        networkFilter: adapter.network,
      }),
      registry: new RegistryProvider({ nodeEnv: 'test' }).client,
      holderId,
      startBlockNumber: 100n,
      logger: logger as unknown as StructuredLogger,
    });
  }

  function speedUpClock(): void {
    vi.useFakeTimers({
      toFake: ['setTimeout', 'clearTimeout', 'Date'],
      shouldAdvanceTime: true,
      advanceTimeDelta: 200,
    });
  }

  async function tip(): Promise<string | undefined> {
    const [cursor] = await dataSource.query<{ tip: string }[]>(
      'SELECT tip_block::text AS tip FROM monitor_cursors',
    );
    return cursor?.tip;
  }

  const send =
    (...heights: bigint[]): Connection =>
    async ({ signal, onBlock }) => {
      for (const height of heights) await onBlock(chain.frame(height));
      await untilAborted(signal);
    };

  it('stores streamed blocks, and tells the stream the last block it has', async () => {
    chain.connections = [send(101n, 102n)];

    await worker.start();

    await vi.waitFor(async () => { expect(await tip()).toBe('102'); }, WAIT);
    expect(chain.resumedAfter).toEqual([100n]);
  });

  it('names no block to resume from when it has none', async () => {
    chain.isPollingDown = true;

    await worker.start();

    await vi.waitFor(() => { expect(chain.resumedAfter).toEqual([undefined]); }, WAIT);
    expect(await tip()).toBeUndefined();
  });

  it('streams what was missed while polling is down', async () => {
    chain.connections = [
      async ({ onBlock }) => {
        await onBlock(chain.frame(101n));
        chain.isPollingDown = true;
      },
      send(102n, 103n),
    ];

    await worker.start();

    await vi.waitFor(async () => { expect(await tip()).toBe('103'); }, WAIT);
    expect(chain.resumedAfter).toEqual([100n, 101n]);
  });

  it('polls a block at once when the streamed one may miss payments, and stays on the stream', async () => {
    chain.connections = [
      async ({ signal, onBlock }) => {
        await onBlock(chain.frame(101n));
        await onBlock(chain.frameWithGaps(102n));
        await onBlock(chain.frame(103n));
        await untilAborted(signal);
      },
    ];

    await worker.start();

    await vi.waitFor(async () => { expect(await tip()).toBe('103'); }, WAIT);
    expect(chain.polledHeights).toEqual([100n, 102n]);
    expect(chain.resumedAfter).toHaveLength(1);
  });

  it('does not store a block that may miss payments while polling is down', async () => {
    chain.connections = [
      async ({ signal, onBlock }) => {
        await onBlock(chain.frame(101n));
        chain.isPollingDown = true;
        await onBlock(chain.frameWithGaps(102n));
        await untilAborted(signal);
      },
    ];

    await worker.start();

    await vi.waitFor(() => {
      expect(warn).toHaveBeenCalledWith('monitor_stream_block_failed', expect.anything());
    }, WAIT);
    expect(await tip()).toBe('101');
    chain.polledTip = 102n;
    chain.isPollingDown = false;
    await vi.waitFor(async () => { expect(await tip()).toBe('102'); }, WAIT);
    expect(chain.polledHeights).toContain(102n);
  });

  it('comes back to the stream after it failed several times', async () => {
    const fail: Connection = () => Promise.reject(new Error('refused'));
    chain.connections = [fail, fail, fail, send(101n)];
    speedUpClock();

    await worker.start();

    await vi.waitFor(async () => { expect(await tip()).toBe('101'); }, WAIT);
    expect(warn.mock.calls.filter(([event]) => event === 'monitor_stream_dropped')).toHaveLength(3);
  });

  it('rests longer after each failure, and briefly after a stream that delivered', async () => {
    const fail: Connection = () => Promise.reject(new Error('refused'));
    const deliver: Connection = ({ onBlock }) => onBlock(chain.frame(101n));
    chain.connections = [fail, fail, fail, deliver];
    speedUpClock();

    await worker.start();

    await vi.waitFor(() => { expect(chain.openedAt).toHaveLength(5); }, WAIT);
    const rests = chain.openedAt.slice(1).map((at, i) => at - (chain.openedAt[i] ?? 0));
    expect(rests[0]).toBeGreaterThanOrEqual(2_000);
    expect(rests[1]).toBeGreaterThanOrEqual(4_000);
    expect(rests[2]).toBeGreaterThanOrEqual(8_000);
    expect(rests[3]).toBeLessThan(4_000);
  });

  it('expects polled nodes to know what was streamed', async () => {
    chain.connections = [({ onBlock }) => onBlock(chain.frame(101n))];

    await worker.start();

    await vi.waitFor(() => { expect(chain.resumedAfter).toHaveLength(2); }, WAIT);
    expect(chain.expectedTips.at(-1)).toBe(101n);
  });

  it('opens no stream while another instance follows the network', async () => {
    await worker.start();
    const standbyChain = new StreamingChain();
    const standby = newWorker(standbyChain, 'standby');

    await standby.start();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await standby.stop();

    expect(standbyChain.resumedAfter).toEqual([]);
    expect(chain.resumedAfter).toHaveLength(1);
  });

  it('polls through a gap that is too long for the stream, then streams again', async () => {
    chain.connections = [
      (stream) => {
        chain.polledTip = 270n;
        return send(271n)(stream);
      },
      send(271n),
    ];

    await worker.start();

    await vi.waitFor(async () => { expect(await tip()).toBe('271'); }, WAIT);
    expect(chain.resumedAfter).toEqual([100n, 270n]);
  });

  it('polls to replace a block that the stream no longer builds on', async () => {
    chain.connections = [
      async (stream) => {
        await stream.onBlock(chain.frame(101n));
        await stream.onBlock(chain.frame(102n));
        chain.forkedFrom = 102n;
        chain.polledTip = 103n;
        await send(103n)(stream);
      },
    ];

    await worker.start();

    await vi.waitFor(async () => {
      const [cursor] = await dataSource.query<object[]>(
        'SELECT tip_block::text AS tip, tip_hash AS hash FROM monitor_cursors',
      );
      expect(cursor).toEqual({ tip: '103', hash: chain.frame(103n).header.hash });
    }, WAIT);
  });

  it('does not blame the stream when storing a block fails', async () => {
    let streamFailed = false;
    chain.connections = [
      async (stream) => {
        chain.isPollingDown = true;
        await stream.onBlock(chain.frame(103n)).catch(() => { streamFailed = true; });
        chain.isPollingDown = false;
      },
    ];

    await worker.start();

    await vi.waitFor(() => { expect(chain.resumedAfter).toHaveLength(2); }, WAIT);
    expect(streamFailed).toBe(false);
    expect(warn).toHaveBeenCalledWith('monitor_stream_block_failed', expect.anything());
  });
});
