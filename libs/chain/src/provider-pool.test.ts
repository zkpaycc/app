import { StructuredLogger } from '@app/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { collect } from '../../../test/collect.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../test/json-rpc-server.js';
import { callJsonRpc, type JsonRpcBatchItemResult } from './json-rpc.js';
import { RpcProviderPool, type CallOptions, type RpcProviderPoolOptions } from './provider-pool.js';
import { parseRpcConfigJson, type ProviderEntry } from './rpc-config.js';
import { RateLimitedError } from './rpc-errors.js';

vi.mock('node:timers/promises', () => import('../../../test/virtual-time.js'));

const NETWORK = 'eip155:8453';
const HEAD = { methodClass: 'head' } as const;
const BLOCK = { methodClass: 'block' } as const;

type Answers = readonly JsonRpcBatchItemResult[];
const asTheyAre = (answers: Answers): Answers => answers;

describe('RpcProviderPool', () => {
  let first: JsonRpcTestServer;
  let second: JsonRpcTestServer;
  let logs: Record<string, unknown>[];

  beforeEach(async () => {
    [first, second] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
    first.answers = { eth_blockNumber: { result: '0x1' }, eth_call: { result: '0x' } };
    second.answers = { eth_blockNumber: { result: '0x2' }, eth_call: { result: '0x' } };
    logs = [];
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    vi.useRealTimers();
    first.close();
    second.close();
  });

  function newPool(
    entries: readonly Partial<ProviderEntry>[] = [{}, {}],
    options: Partial<RpcProviderPoolOptions> = {},
  ): RpcProviderPool {
    const servers = [first, second];
    const providers = entries.map((entry, index) => ({
      name: ['first', 'second'][index],
      url: servers[index]?.url,
      ...entry,
    }));
    const { networks } = parseRpcConfigJson(JSON.stringify({ networks: { [NETWORK]: providers } }));
    return new RpcProviderPool({
      network: NETWORK,
      providers: networks[NETWORK] ?? [],
      logger: new StructuredLogger({
        service: 'test',
        sink: (line) => logs.push(JSON.parse(line) as Record<string, unknown>),
      }),
      ...options,
    });
  }

  function readHeight(pool: RpcProviderPool, options: CallOptions<string> = HEAD): Promise<string> {
    return pool.jsonRpc<string>('eth_blockNumber', [], options);
  }

  async function failTimes(times: number, call: () => Promise<unknown>): Promise<void> {
    for (let i = 0; i < times; i += 1) await expect(call()).rejects.toThrow();
  }

  const askedMethods = ({ requests }: JsonRpcTestServer): string[] =>
    requests.map(({ method }) => method);

  it('needs a provider', () => {
    expect(() => new RpcProviderPool({ network: NETWORK, providers: [] })).toThrow(
      'requires at least one provider',
    );
  });

  describe('asking one provider after the other', () => {
    it('stops at the first one that answers', async () => {
      expect(await readHeight(newPool())).toBe('0x1');
      expect(second.requests).toEqual([]);
    });

    it.each([
      ['cannot be reached', { url: 'http://127.0.0.1:1' }, {}],
      ['answers with an HTTP error', {}, { refuse: () => ({ status: 503 }) }],
      ['refuses the call', {}, { answers: { eth_blockNumber: { error: { code: -32601 } } } }],
      ['takes too long', {}, { delayMs: 2_000 }],
      ['speaks another protocol', { transport: 'grpc' }, {}],
    ] as const)('goes on when one %s', async (_, entry, behavior) => {
      Object.assign(first, behavior);

      expect(await readHeight(newPool([entry, {}]))).toBe('0x2');
    });

    it('goes on when the caller finds an answer wrong', async () => {
      const read = newPool().jsonRpc('eth_blockNumber', [], HEAD, (height: string) => {
        if (height === '0x1') throw new Error('That cannot be');
        return Number(height);
      });

      expect(await read).toBe(2);
    });

    it('goes on when a call does not stop at the end of its time', async () => {
      const answer = newPool().read('eth_blockNumber', HEAD, ({ name }) =>
        name === 'first' ? new Promise(() => undefined) : Promise.resolve(name),
      );
      await vi.advanceTimersByTimeAsync(2_000);

      expect(await answer).toBe('second');
    });

    it('goes on sooner for a caller that is waited for itself', async () => {
      const answer = newPool([{}, {}], { answerWithinMs: 500 }).read('eth_call', BLOCK, ({ name }) =>
        name === 'first' ? new Promise(() => undefined) : Promise.resolve(name),
      );
      await vi.advanceTimersByTimeAsync(500);

      expect(await answer).toBe('second');
    });

    it('does not wait longer than usual for such a caller', async () => {
      const answer = newPool([{}, {}], { answerWithinMs: 60_000 }).read('eth_blockNumber', HEAD, ({ name }) =>
        name === 'first' ? new Promise(() => undefined) : Promise.resolve(name),
      );
      await vi.advanceTimersByTimeAsync(2_000);

      expect(await answer).toBe('second');
    });

    it('goes on past one that does not suit the call', async () => {
      const isSuitable = ({ capabilities }: ProviderEntry): boolean =>
        capabilities.blockReceipts !== false;
      const pool = newPool([{ capabilities: { blockReceipts: false } }, {}]);

      expect(await readHeight(pool, { ...HEAD, isSuitable })).toBe('0x2');
    });

    it('tells why each one failed', async () => {
      first.refuse = () => ({ status: 503 });
      second.answers = { eth_blockNumber: { error: { code: -32000, message: 'syncing' } } };

      await expect(readHeight(newPool())).rejects.toThrow(
        'All RPC providers failed for eip155:8453 (eth_blockNumber): first: HTTP 503; second: RPC error -32000: syncing',
      );
    });

    it('asks nobody else when a contract failed, and does not hold it against the provider', async () => {
      first.answers = { eth_call: { error: { code: 3, message: 'execution reverted' } } };
      const pool = newPool();

      await failTimes(25, () => pool.jsonRpc('eth_call', [], BLOCK));

      expect(first.requests).toHaveLength(25);
      expect(second.requests).toEqual([]);
    });

    it('asks nobody else for an unsupported transaction version (-32015), and does not pause the provider', async () => {
      first.answers = {
        getTransaction: {
          error: {
            code: -32015,
            message: 'Transaction version (2) is not supported by the requesting client.',
          },
        },
      };
      const pool = newPool();

      await failTimes(25, () => pool.jsonRpc('getTransaction', [], BLOCK));

      expect(first.requests).toHaveLength(25);
      expect(second.requests).toEqual([]);

      first.answers = { getTransaction: { result: 'ok' } };
      expect(await pool.jsonRpc('getTransaction', [], BLOCK)).toBe('ok');
      expect(first.requests).toHaveLength(26);
      expect(second.requests).toEqual([]);
    });

    it('refuses to send anything that writes', async () => {
      const pool = newPool();
      const send = { method: 'eth_sendRawTransaction', params: ['0x00'] };
      const refusal = 'only reads, so it does not send "eth_sendRawTransaction"';

      await expect(pool.jsonRpc(send.method, send.params, BLOCK)).rejects.toThrow(refusal);
      await expect(
        pool.jsonRpcBatch([{ method: 'eth_call', params: [] }, send], BLOCK, asTheyAre),
      ).rejects.toThrow(refusal);
      expect(first.requests).toEqual([]);
    });
  });

  describe('an answer that shows the provider does not know better yet', () => {
    const wants = (height: string): CallOptions<string> => ({
      ...HEAD,
      isInconclusive: (value) => value !== height,
    });

    it('is passed over for that of a provider that does', async () => {
      expect(await readHeight(newPool(), wants('0x2'))).toBe('0x2');
    });

    it('is returned when nobody knows better, and does not hold back the provider', async () => {
      const pool = newPool();

      for (let i = 0; i < 25; i += 1) expect(await readHeight(pool, wants('0x3'))).toBe('0x1');

      expect(first.requests).toHaveLength(25);
    });

    it('is the one that the caller likes best when nobody knows better', async () => {
      const best = (heights: readonly string[]): string => heights.join(' or ');

      expect(await readHeight(newPool(), { ...wants('0x3'), best })).toBe('0x1 or 0x2');
    });
  });

  describe('a slow provider', () => {
    it('comes after a faster one once it was slow twice', async () => {
      first.delayMs = 1_900;
      const pool = newPool();

      expect([await readHeight(pool), await readHeight(pool)]).toEqual(['0x1', '0x2']);
    });

    it('gets another chance after a minute', async () => {
      first.delayMs = 1_900;
      const pool = newPool();
      await readHeight(pool);
      first.delayMs = 0;

      vi.advanceTimersByTime(59_000);
      expect(await readHeight(pool)).toBe('0x2');
      vi.advanceTimersByTime(1_000);
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('stays first while it answers within a second', async () => {
      first.delayMs = 900;
      const pool = newPool();

      expect([await readHeight(pool), await readHeight(pool)]).toEqual(['0x1', '0x1']);
    });

    it('does not lose its place over a single slow answer', async () => {
      const pool = newPool();
      first.delayMs = 100;
      await readHeight(pool);
      first.delayMs = 1_900;
      await readHeight(pool);

      expect(await readHeight(pool)).toBe('0x1');
    });

    it('is slow only for the kind of call that was', async () => {
      first.delayMs = 1_900;
      const pool = newPool();
      await readHeight(pool);

      expect(await readHeight(pool, BLOCK)).toBe('0x1');
    });
  });

  describe('hearing one node of each company', () => {
    const ONE = { name: 'one', url: 'https://node.one.test' };
    const ONE_TOO = { name: 'one too', url: 'https://stream.one.test' };
    const OTHER = { name: 'other', url: 'https://node.other.test' };

    async function hear(
      entries: readonly Partial<ProviderEntry>[],
      options: { readonly besides?: string; readonly down?: readonly string[] } = {},
    ): Promise<readonly string[]> {
      const { besides, down = [] } = options;
      const answers = newPool(entries).readEach(
        'getTransaction',
        { ...HEAD, besides },
        ({ name }) =>
          down.includes(name) ? Promise.reject(new Error('is down')) : Promise.resolve(name),
      );
      const heard: string[] = [];
      for await (const answer of answers) {
        heard.push(answer.status === 'answered' ? answer.value : String(answer.reason));
      }
      return heard;
    }

    it('asks only one of two nodes that belong together', async () => {
      expect(await hear([ONE, ONE_TOO, OTHER])).toEqual(['one', 'other']);
    });

    it('leaves out the company of the provider that the caller has heard already', async () => {
      expect(await hear([ONE, ONE_TOO, OTHER], { besides: 'one too' })).toEqual(['other']);
      expect(await hear([ONE, ONE_TOO], { besides: 'one' })).toEqual([]);
    });

    it('asks the next node of a company when one does not answer', async () => {
      expect(await hear([ONE, ONE_TOO, OTHER], { down: ['one'] })).toEqual(['one too', 'other']);
    });

    it('ends with the companies that do not answer, and why', async () => {
      expect(await hear([ONE, OTHER], { down: ['one'] })).toEqual([
        'other',
        'Error: one: is down',
      ]);
    });

    it('tells of a company that gets a pause too', async () => {
      const pool = newPool([ONE, OTHER]);
      const limited = new RateLimitedError('one', 'HTTP 429', { retryAfterMs: 15_000 });
      await pool.read('getSlot', HEAD, ({ name }) =>
        name === 'one' ? Promise.reject(limited) : Promise.resolve(name),
      );

      const answers = await collect(
        pool.readEach('getSlot', HEAD, ({ name }) => Promise.resolve(name)),
      );

      expect(answers).toMatchObject([
        { value: 'other' },
        {
          status: 'failed',
          reason: { message: 'one.test is not available right now' },
        },
      ]);
    });

    describe('that does not answer', () => {
      let pool: RpcProviderPool;
      let isSilent: boolean;

      beforeEach(() => {
        pool = newPool([ONE]);
        isSilent = true;
      });

      async function statusAfter(seconds: number): Promise<string | undefined> {
        vi.advanceTimersByTime(seconds * 1_000);
        const [answer] = await collect(
          pool.readEach('getTransaction', HEAD, () =>
            isSilent ? Promise.reject(new Error('HTTP 503')) : Promise.resolve('0x1'),
          ),
        );
        return answer?.status;
      }

      it('calls it down after a minute', async () => {
        expect([await statusAfter(0), await statusAfter(59), await statusAfter(1)]).toEqual([
          'failed',
          'failed',
          'down',
        ]);
      });

      it('starts the minute again with every answer', async () => {
        await statusAfter(0);
        isSilent = false;
        await statusAfter(50);
        isSilent = true;

        expect([await statusAfter(10), await statusAfter(59)]).toEqual(['failed', 'failed']);
      });

      it('does not count the time in which nobody asked it', async () => {
        await statusAfter(0);

        expect(await statusAfter(600)).toBe('failed');
      });
    });

    it('asks nobody else once the caller has heard enough', async () => {
      const asked: string[] = [];
      const answers = newPool([ONE, OTHER]).readEach('getSlot', HEAD, ({ name }) => {
        asked.push(name);
        return Promise.resolve(name);
      });

      for await (const answer of answers) if (answer.status === 'answered') break;

      expect(asked).toEqual(['one']);
    });

    it('takes every address for a company of its own, as it names none', async () => {
      const local = ['http://127.0.0.1:8545', 'http://127.0.0.1:8546', 'http://localhost:8545'];

      const heard = await hear(local.map((url, index) => ({ name: String(index), url })));

      expect(heard).toEqual(['0', '1', '2']);
    });

    it('sends several calls to each as one request', async () => {
      const calls = [{ method: 'eth_blockNumber', params: [] }, { method: 'eth_call', params: [] }];

      const answers = await collect(
        newPool().jsonRpcBatchEach(calls, BLOCK, (results: Answers) => results),
      );

      expect(answers).toMatchObject([
        { value: [{ result: '0x1' }, { result: '0x' }] },
        { value: [{ result: '0x2' }, { result: '0x' }] },
      ]);
    });
  });

  describe('our own limit on the calls a second', () => {
    const TEN_A_SECOND = { capabilities: { rateLimitRps: 10 } };

    it('spreads the calls', async () => {
      const pool = newPool([TEN_A_SECOND]);
      const startedAt = performance.now();

      for (let i = 0; i < 6; i += 1) await readHeight(pool);

      expect(performance.now() - startedAt).toBe(500);
    });

    it('does not take the wait for a provider that does not answer', async () => {
      const pool = newPool([TEN_A_SECOND]);
      await readHeight(pool, { ...HEAD, rateLimitCost: 25 });

      expect(await readHeight(pool)).toBe('0x1');
    });

    it('asks another provider rather than wait for more than a second', async () => {
      const pool = newPool([TEN_A_SECOND, {}]);
      await readHeight(pool, { ...HEAD, rateLimitCost: 11 });

      expect(await readHeight(pool)).toBe('0x2');
    });

    describe('for a caller that is waited for itself', () => {
      const poolWithin = (answerWithinMs: number, ...entries: Partial<ProviderEntry>[]) =>
        newPool(entries, { answerWithinMs });

      it('counts the wait into the time of the call', async () => {
        const pool = poolWithin(1_000, TEN_A_SECOND);
        await readHeight(pool, { ...HEAD, rateLimitCost: 5 });
        const startedAt = performance.now();
        const call = pool.read('eth_call', BLOCK, () => new Promise(() => undefined));
        const failure = call.catch(() => performance.now() - startedAt);
        await vi.advanceTimersByTimeAsync(2_000);

        expect(await failure).toBe(1_000);
      });

      it('asks another provider when the wait would take more than half of it', async () => {
        const pool = poolWithin(1_000, TEN_A_SECOND, {});
        await readHeight(pool, { ...HEAD, rateLimitCost: 6 });

        expect(await readHeight(pool)).toBe('0x2');
      });

      it('fails at once when there is no other one', async () => {
        const pool = poolWithin(1_000, TEN_A_SECOND);
        await readHeight(pool, { ...HEAD, rateLimitCost: 6 });

        await expect(readHeight(pool)).rejects.toThrow('none is available right now');
      });
    });
  });

  describe('a provider that limits us', () => {
    const tooMany = { status: 429 };

    it('gets a pause for every call, longer each time', async () => {
      first.refuse = () => tooMany;
      const pool = newPool([{}]);

      for (const pause of [1_500, 3_000, 6_000, 12_000, 15_000, 15_000]) {
        const asked = first.requests.length;
        await expect(readHeight(pool)).rejects.toThrow('HTTP 429');
        vi.advanceTimersByTime(pause - 1);
        await expect(readHeight(pool, BLOCK)).rejects.toThrow('none is available right now');
        expect(first.requests).toHaveLength(asked + 1);
        vi.advanceTimersByTime(1);
      }
    });

    it('starts again with a short pause after an answer', async () => {
      const pool = newPool([{}]);
      first.refuse = () => tooMany;
      await failTimes(1, () => readHeight(pool));
      vi.advanceTimersByTime(1_500);
      await failTimes(1, () => readHeight(pool));
      vi.advanceTimersByTime(3_000);
      first.refuse = undefined;
      await readHeight(pool);

      first.refuse = () => tooMany;
      await failTimes(1, () => readHeight(pool));
      vi.advanceTimersByTime(1_500);
      first.refuse = undefined;

      expect(await readHeight(pool)).toBe('0x1');
    });

    it('gets the pause that it asks for', async () => {
      first.refuse = () => ({ ...tooMany, headers: { 'retry-after': '7' } });
      const pool = newPool([{}]);
      await failTimes(1, () => readHeight(pool));
      first.refuse = undefined;

      vi.advanceTimersByTime(6_999);
      await expect(readHeight(pool)).rejects.toThrow('none is available');
      vi.advanceTimersByTime(1);
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('is asked for other methods when it says that only one is used up', async () => {
      const headers = { 'x-ratelimit-method-remaining': '-1', 'x-ratelimit-rps-remaining': '242' };
      first.refuse = () => ({ ...tooMany, headers });
      const pool = newPool([{}]);
      await failTimes(1, () => pool.jsonRpc('eth_call', [], BLOCK));
      first.refuse = undefined;

      await expect(pool.jsonRpc('eth_call', [], BLOCK)).rejects.toThrow('none is available');
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('gets one pause for calls that it limits at the same time', async () => {
      first.refuse = () => tooMany;
      const pool = newPool([{}]);
      await Promise.allSettled(Array.from({ length: 8 }, () => readHeight(pool)));
      first.refuse = undefined;
      vi.advanceTimersByTime(1_500);

      expect(await readHeight(pool)).toBe('0x1');
    });

    it('is not taken for a broken one', async () => {
      first.refuse = () => tooMany;
      const pool = newPool([{}]);
      for (let i = 0; i < 12; i += 1) {
        await failTimes(1, () => readHeight(pool));
        vi.advanceTimersByTime(15_000);
      }
      first.refuse = undefined;

      expect(await readHeight(pool)).toBe('0x1');
    });
  });

  describe('a provider that keeps failing', () => {
    async function breakFirst(pool: RpcProviderPool): Promise<void> {
      first.refuse = () => ({ status: 503 });
      await failTimes(10, () => readHeight(pool));
    }

    it('gets a pause of 30 seconds after 10 failures', async () => {
      const pool = newPool([{}]);
      await breakFirst(pool);
      first.refuse = undefined;

      vi.advanceTimersByTime(29_999);
      await expect(readHeight(pool)).rejects.toThrow('none is available');
      vi.advanceTimersByTime(1);
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('gets no longer pause when a call from before it ends', async () => {
      const pool = newPool([{}]);
      const answer = Promise.withResolvers<string>();
      const earlierCall = pool.read('eth_blockNumber', HEAD, () => answer.promise);
      await breakFirst(pool);
      first.refuse = undefined;
      vi.advanceTimersByTime(1_000);
      answer.resolve('0x1');
      await earlierCall;

      vi.advanceTimersByTime(29_000);
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('gets it when 10 of the last 20 calls failed, not after 10 in all', async () => {
      const pool = newPool([{}]);
      first.refuse = () => ({ status: 503 });
      await failTimes(9, () => readHeight(pool));
      first.refuse = undefined;
      for (let i = 0; i < 12; i += 1) await readHeight(pool);
      first.refuse = () => ({ status: 503 });

      await failTimes(2, () => readHeight(pool));
      expect(first.requests).toHaveLength(23);
      await failTimes(1, () => readHeight(pool));
      expect(first.requests).toHaveLength(24);
    });

    it('is still asked for other kinds of calls', async () => {
      const pool = newPool([{}]);
      await breakFirst(pool);
      first.refuse = undefined;

      expect(await readHeight(pool, BLOCK)).toBe('0x1');
    });

    it('is still asked for simulations, as the code that they run can make them fail', async () => {
      const pool = newPool([{}]);
      const simulate = (): Promise<string> => readHeight(pool, { methodClass: 'simulation' });
      first.refuse = () => ({ status: 503 });
      await failTimes(10, simulate);
      first.refuse = undefined;

      expect(await simulate()).toBe('0x1');
    });

    it('gets one call to show that it works again, and the others go elsewhere', async () => {
      const pool = newPool();
      first.refuse = () => ({ status: 503 });
      for (let i = 0; i < 10; i += 1) await readHeight(pool);
      first.refuse = undefined;
      vi.advanceTimersByTime(30_000);

      const heights = await Promise.all(Array.from({ length: 10 }, () => readHeight(pool)));

      expect(heights.filter((height) => height === '0x1')).toHaveLength(1);
      expect(await readHeight(pool)).toBe('0x1');
    });

    it('gets another pause when that call fails', async () => {
      const pool = newPool([{}]);
      await breakFirst(pool);
      vi.advanceTimersByTime(30_000);

      await expect(readHeight(pool)).rejects.toThrow('HTTP 503');
      await expect(readHeight(pool)).rejects.toThrow('none is available');
    });

    it('is reported once when it stops and once when it works again', async () => {
      const pool = newPool([{}]);
      await breakFirst(pool);
      vi.advanceTimersByTime(30_000);
      await failTimes(1, () => readHeight(pool));
      first.refuse = undefined;
      vi.advanceTimersByTime(30_000);
      await readHeight(pool);

      const details = { network: NETWORK, provider: 'first', methodClass: 'head' };
      expect(logs).toMatchObject([
        { message: 'rpc_provider_paused', level: 'warn', ...details },
        { message: 'rpc_provider_resumed', level: 'info', ...details },
      ]);
    });
  });

  describe('a provider of another network', () => {
    let asked: string[];

    beforeEach(() => {
      asked = [];
    });

    const poolThatChecks = (entries?: readonly Partial<ProviderEntry>[]): RpcProviderPool =>
      newPool(entries, {
        servesOtherNetwork: ({ name }) => {
          asked.push(name);
          return Promise.resolve(name === 'first');
        },
      });

    it('is never asked for anything else, and reported once', async () => {
      const pool = poolThatChecks();

      const heights = await Promise.all(Array.from({ length: 5 }, () => readHeight(pool)));

      expect([...heights, await readHeight(pool, BLOCK)]).toEqual(Array(6).fill('0x2'));
      expect(first.requests).toEqual([]);
      expect(logs).toMatchObject([
        { message: 'rpc_provider_on_other_network', level: 'error', provider: 'first' },
      ]);
    });

    it('gets no transaction and no stream', async () => {
      const pool = poolThatChecks([{ transport: 'grpc' }, { transport: 'grpc' }]);
      const opened: string[] = [];

      await pool.stream('grpc', new AbortController().signal, ({ name }) => {
        opened.push(name);
        return Promise.resolve();
      });

      expect(opened).toEqual(['second']);
      expect(pool.getProvidersForTransport('grpc').map(({ name }) => name)).toEqual(['second']);
    });

    it('is told apart by one question to each provider', async () => {
      const pool = poolThatChecks();

      await readHeight(pool);
      await readHeight(pool, BLOCK);

      expect(asked).toEqual(['first', 'second']);
    });

    it('gets a pause for every method when only the question for its network is limited', async () => {
      const servesOtherNetwork = vi
        .fn<() => Promise<boolean>>()
        .mockResolvedValue(false)
        .mockRejectedValueOnce(new RateLimitedError('first', 'HTTP 429', { methodOnly: true }));
      const pool = newPool([{}], { servesOtherNetwork });
      await expect(readHeight(pool)).rejects.toThrow('HTTP 429');

      await expect(pool.jsonRpc('eth_call', [], BLOCK)).rejects.toThrow('none is available');
      vi.advanceTimersByTime(1_500);
      expect(await pool.jsonRpc('eth_call', [], BLOCK)).toBe('0x');
      expect(await readHeight(pool)).toBe('0x1');
      expect(servesOtherNetwork).toHaveBeenCalledTimes(2);
    });

    it('is asked again as long as nobody knows its network', async () => {
      const answers = [new Error('down'), false];
      const pool = newPool([{}], {
        servesOtherNetwork: () => {
          const answer = answers.shift();
          return typeof answer === 'boolean'
            ? Promise.resolve(answer)
            : Promise.reject(answer as Error);
        },
      });

      await expect(readHeight(pool)).rejects.toThrow('first: down');
      expect(first.requests).toEqual([]);
      expect(await readHeight(pool)).toBe('0x1');
    });
  });

  describe('calls in one request', () => {
    const calls = ['eth_blockNumber', 'eth_call'].map((method) => ({ method, params: [] }));
    const askAtOnce = (pool: RpcProviderPool): Promise<Answers> =>
      pool.jsonRpcBatch(calls, BLOCK, asTheyAre);
    const answersOf = (height: string): Answers => [
      { ok: true, result: height },
      { ok: true, result: '0x' },
    ];

    it('are answered in their order', async () => {
      const error = { code: 3, message: 'execution reverted' };
      first.answers = { eth_blockNumber: { result: '0x1' }, eth_call: { error } };

      const answers = await askAtOnce(newPool());

      expect(answers).toEqual([
        { ok: true, result: '0x1' },
        { ok: false, error },
      ]);
      expect(first.batchSizes).toEqual([2]);
    });

    it('go to the next provider when the caller finds the answers wrong together', async () => {
      const read = newPool().jsonRpcBatch(calls, BLOCK, ([height]: Answers) => {
        if (height?.ok === true && height.result === '0x2') return height.result;
        throw new Error('They do not fit');
      });

      expect(await read).toBe('0x2');
    });

    it('go to the next provider when one of them is limited', async () => {
      first.answers = {
        eth_blockNumber: { result: '0x1' },
        eth_call: { error: { code: -32011, message: 'request limit reached' } },
      };

      expect(await askAtOnce(newPool())).toEqual(answersOf('0x2'));
    });

    it('go to the next provider when one of them has no answer', async () => {
      first.answers = { ...first.answers, eth_call: {} as never };

      expect(await askAtOnce(newPool())).toEqual(answersOf('0x2'));
    });

    it('go one by one to a provider that takes no batches, which is asked again after 10 minutes', async () => {
      const refusal = { status: 400, body: { error: { message: 'too many calls' } } };
      first.refuse = (batchSize) => (batchSize > 1 ? refusal : undefined);
      const pool = newPool([{}]);

      expect(await askAtOnce(pool)).toEqual(answersOf('0x1'));
      vi.advanceTimersByTime(599_999);
      await askAtOnce(pool);
      expect(first.batchSizes).toEqual([2, 1, 1, 1, 1]);

      first.refuse = undefined;
      vi.advanceTimersByTime(1);
      await askAtOnce(pool);
      expect(first.batchSizes.slice(5)).toEqual([2]);
    });

    it('count towards our own limit once, also when they go one by one', async () => {
      first.refuse = (batchSize) => (batchSize > 1 ? { status: 400 } : undefined);
      const pool = newPool([{ capabilities: { rateLimitRps: 10 } }]);
      const startedAt = performance.now();

      await askAtOnce(pool);
      await readHeight(pool);

      expect(performance.now() - startedAt).toBe(200);
    });

    it('are as many as the most modest provider takes', () => {
      const limitedTo = (maxBatchSize: number): Partial<ProviderEntry> => ({
        capabilities: { maxBatchSize },
      });

      expect(newPool().getMaxBatchSize()).toBe(24);
      expect(newPool([{}, limitedTo(3)]).getMaxBatchSize()).toBe(3);
      expect(newPool([limitedTo(100)]).getMaxBatchSize()).toBe(24);
    });
  });

  describe('asking all providers', () => {
    it('leaves out those that do not answer', async () => {
      first.refuse = () => ({ status: 503 });

      const heights = await newPool().readAll('eth_blockNumber', HEAD, (provider, signal) =>
        callJsonRpc(provider, 'eth_blockNumber', [], signal),
      );

      expect(heights).toEqual(['0x2']);
    });

    it('fails when none answers', async () => {
      const call = newPool().readAll('eth_blockNumber', HEAD, ({ name }) =>
        Promise.reject(new Error(`${name} is down`)),
      );

      await expect(call).rejects.toThrow('first: first is down; second: second is down');
    });
  });

  describe('a stream', () => {
    const { signal } = new AbortController();
    const GRPC = { transport: 'grpc' } as const;
    const dropped = (name: string): Promise<void> => Promise.reject(new Error(`${name} dropped`));
    let opened: string[];

    beforeEach(() => {
      opened = [];
    });

    const openWith =
      (run: (name: string) => Promise<void>) =>
      ({ name }: ProviderEntry): Promise<void> => {
        opened.push(name);
        return run(name);
      };
    const openAndEnd = openWith(() => Promise.resolve());

    it('is only opened on a provider that is configured for it', async () => {
      await newPool([{}, GRPC]).stream('grpc', signal, openAndEnd);

      expect(opened).toEqual(['second']);
      expect(newPool([{}, GRPC]).canStream('grpc')).toBe(true);
      expect(newPool().canStream('grpc')).toBe(false);
      await expect(newPool().stream('grpc', signal, openAndEnd)).rejects.toThrow(
        `No grpc provider is configured for ${NETWORK}`,
      );
    });

    it('moves to the next provider when one drops it, and tells why when all did', async () => {
      const open = openWith((name) => (name === 'first' ? dropped(name) : Promise.resolve()));
      await newPool([GRPC, GRPC]).stream('grpc', signal, open);

      expect(opened).toEqual(['first', 'second']);
      await expect(newPool([GRPC, GRPC]).stream('grpc', signal, openWith(dropped))).rejects.toThrow(
        'first: first dropped; second: second dropped',
      );
    });

    it('is not opened again after an abort', async () => {
      const controller = new AbortController();
      const open = openWith((name) => {
        controller.abort();
        return dropped(name);
      });
      await newPool([GRPC, GRPC]).stream('grpc', controller.signal, open);

      expect(opened).toEqual(['first']);
    });

    it('starts behind the provider that ended the last one, but not after an abort', async () => {
      const pool = newPool([GRPC, GRPC]);
      const controller = new AbortController();

      await pool.stream('grpc', signal, openAndEnd);
      await pool.stream('grpc', signal, openAndEnd);
      await pool.stream(
        'grpc',
        controller.signal,
        openWith(() => {
          controller.abort();
          return Promise.resolve();
        }),
      );
      await pool.stream('grpc', signal, openAndEnd);

      expect(opened).toEqual(['first', 'second', 'first', 'first']);
    });
  });

  it('gives transactions to the providers that speak the protocol, or do not say which', () => {
    const pool = newPool([{ transport: 'graphql' }, { transport: undefined }]);

    expect(pool.getProvidersForTransport('grpc').map(({ name }) => name)).toEqual(['second']);
  });

  it('asks for each method of a batch only once in its name', async () => {
    first.refuse = () => ({ status: 503 });
    const calls = ['eth_call', 'eth_call'].map((method) => ({ method, params: [] }));

    await expect(newPool([{}]).jsonRpcBatch(calls, BLOCK, asTheyAre)).rejects.toThrow(
      '(batch(eth_call))',
    );
    expect(askedMethods(first)).toEqual(['eth_call', 'eth_call']);
  });
});
