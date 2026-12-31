import type { ServerHttp2Stream } from 'node:http2';
import { base58 } from '@scure/base';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../../../test/eventually.js';
import {
  finishResponse,
  grpcFrame,
  onGrpcMessage,
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../../../test/grpc-server.js';
import { providerAt } from '../../../../../test/provider-at.js';
import { RpcProviderPool } from '../../provider-pool.js';
import { AccountFilter } from './account-filter.js';
import { YellowstoneClient, type YellowstoneBlock } from './client.js';
import {
  SubscribeRequest,
  SubscribeUpdate,
  type SubscribeRequestMessage,
  type SubscribeUpdateMessage,
} from './messages.js';
import {
  RECORDED_BLOCK_META,
  RECORDED_FAILED_TRANSACTION,
  RECORDED_PROGRAM,
  RECORDED_REQUEST,
  RECORDED_TOKEN_TRANSACTION,
  RECORDED_TRANSACTION,
} from '../../../../../test/solana/yellowstone-messages.js';

const SYSTEM_PROGRAM = '11111111111111111111111111111111';
const FIRST = 'HQfCDekCr9SZ5H4REjbirHwigHrEzEkGLm6VJ3keKQZS';
const SECOND = '517rjVxcxSLtAmAZorkgBqdwjNUXvjLC7bgSdc1ynZAr';
const SWEEP_SLOT = 536_106_882n;

function header(slot: bigint): Uint8Array {
  const blockMeta = {
    slot,
    blockhash: `hash-${String(slot)}`,
    blockTime: { timestamp: 1_798_000_000n },
    parentSlot: slot - 1n,
    parentBlockhash: `hash-${String(slot - 1n)}`,
  };
  return encodeUpdate({ oneofKind: 'blockMeta', blockMeta });
}

function encodeUpdate(update: SubscribeUpdateMessage['update']): Uint8Array {
  return SubscribeUpdate.toBinary({ update });
}

type TransactionUpdate = Extract<SubscribeUpdateMessage['update'], { oneofKind: 'transaction' }>;

function recordedTransaction(): TransactionUpdate {
  const { update } = SubscribeUpdate.fromBinary(RECORDED_TRANSACTION);
  if (update.oneofKind !== 'transaction') throw new Error('Expected a transaction');
  return update;
}

function onRequest(
  stream: ServerHttp2Stream,
  listener: (request: SubscribeRequestMessage, raw: Uint8Array) => void,
): void {
  onGrpcMessage(stream, (raw) => {
    listener(SubscribeRequest.fromBinary(raw), raw);
  });
}

describe('YellowstoneClient', () => {
  let servers: GrpcTestServer[];
  let client: YellowstoneClient;
  let accounts: AccountFilter;
  let controller: AbortController;
  let blocks: YellowstoneBlock[];
  let refreshAccounts: () => Promise<void>;

  beforeEach(async () => {
    servers = await Promise.all([startGrpcServer(), startGrpcServer()]);
    client = new YellowstoneClient(
      new RpcProviderPool({
        network: 'solana:devnet',
        providers: servers.map(({ url }) => providerAt(url, { name: url, transport: 'grpc' })),
      }),
    );
    accounts = new AccountFilter(20);
    accounts.add(RECORDED_PROGRAM);
    accounts.add(SYSTEM_PROGRAM);
    controller = new AbortController();
    blocks = [];
    refreshAccounts = () => Promise.resolve();
  });

  afterEach(async () => {
    vi.useRealTimers();
    controller.abort();
    client.close();
    await Promise.all(servers.map((server) => server.close()));
  });

  function subscribe(resumeAfter?: bigint): Promise<void> {
    return client.subscribe({
      signal: controller.signal,
      accounts,
      resumeAfter: () => Promise.resolve(blocks.at(-1)?.slot ?? resumeAfter),
      refreshAccounts: () => refreshAccounts(),
      onBlock(block) {
        blocks.push(block);
        return Promise.resolve();
      },
    });
  }

  function serve(index: number, respond: (stream: ServerHttp2Stream, call: number) => void): void {
    let calls = 0;
    const server = servers[index];
    if (server === undefined) throw new RangeError(`No server ${String(index)}`);
    server.handle = (stream) => {
      startResponse(stream);
      respond(stream, calls++);
    };
  }

  it('sends the same request bytes as the reference client', async () => {
    let sent: SubscribeRequestMessage | undefined;
    serve(0, (stream) => {
      onRequest(stream, (request) => {
        sent = request;
        stream.write(grpcFrame(header(420n)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    if (sent === undefined) throw new Error('Nothing was sent');
    for (const filter of Object.values(sent.transactions)) delete filter.heliusCuckooAccountInclude;
    expect(Buffer.from(SubscribeRequest.toBinary(sent)).toString('hex')).toBe(
      Buffer.from(RECORDED_REQUEST).toString('hex'),
    );
  });

  it('sends the accounts in the field Helius reads as well', async () => {
    let sent: SubscribeRequestMessage | undefined;
    let bytes = Buffer.alloc(0);
    serve(0, (stream) => {
      onRequest(stream, (request, raw) => {
        sent = request;
        bytes = Buffer.from(raw);
        stream.write(grpcFrame(header(420n)));
        finishResponse(stream, 0);
      });
    });

    await subscribe();

    const filter = sent?.transactions['deposits0'];
    expect(filter?.heliusCuckooAccountInclude).toBeDefined();
    expect(filter?.heliusCuckooAccountInclude).toEqual(filter?.cuckooAccountInclude);
    const tagOfField31 = Buffer.from([0xfa, 0x01]);
    expect(bytes.includes(tagOfField31)).toBe(true);
  });

  it('delivers a block with its transactions as the chain recorded them', async () => {
    serve(0, (stream) => {
      stream.write(grpcFrame(header(SWEEP_SLOT - 1n)));
      stream.write(grpcFrame(RECORDED_TRANSACTION));
      stream.write(grpcFrame(RECORDED_BLOCK_META));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks).toHaveLength(1);
    expect(blocks[0]).toMatchObject({
      slot: SWEEP_SLOT,
      blockhash: '49Zf6V7J1jbkfnpLoyxBjJe6LR7EPLKnaWtRbhWdzvz5',
      parentSlot: 536_106_881n,
      parentBlockhash: '2LxKxZqZoxdDqX1gek8VGqNGc3c23SeGTTm7SFmdH9Pv',
      time: new Date(1_798_000_746_000),
      transactions: [
        {
          signature:
            '4B8B6MZUzRSa21xZ3nfZCMqKxDiqjXKgsfDzv5fzWuzAu9xBohs3zaucE4HsmTrEkDjswDwjfdMKYB1AGz9dWCE9',
          accountKeys: [
            'HQfCDekCr9SZ5H4REjbirHwigHrEzEkGLm6VJ3keKQZS',
            '517rjVxcxSLtAmAZorkgBqdwjNUXvjLC7bgSdc1ynZAr',
            'G3xSgUz7TqS63QM8X1yNXXygwodzocDQgzXCCdYpeayR',
            SYSTEM_PROGRAM,
            'ComputeBudget111111111111111111111111111111',
            RECORDED_PROGRAM,
          ],
          failed: false,
          instructions: [
            { programIdIndex: 5, accounts: [2, 1, 1, 3] },
            { programIdIndex: 4, accounts: [] },
          ],
          innerInstructions: [
            {
              index: 0,
              instructions: [
                { programIdIndex: 3, accounts: [2, 1], stackHeight: 2 },
                { programIdIndex: 3, accounts: [2, 1], stackHeight: 2 },
              ],
            },
          ],
          preBalances: [1_000_000_000n, 3_281_016_080n, 20_000_000n, 1n, 1n, 422_300n],
          postBalances: [999_995_000n, 3_301_016_080n, 0n, 1n, 1n, 422_300n],
          preTokenBalances: [],
          postTokenBalances: [],
          logs: expect.arrayContaining([
            `Program ${RECORDED_PROGRAM} invoke [1]`,
            `Program ${RECORDED_PROGRAM} success`,
          ]) as string[],
        },
      ],
    });
  });

  it('delivers blocks without a matching transaction, but not the first one it joins', async () => {
    serve(0, (stream) => {
      for (const slot of [10n, 11n, 12n]) stream.write(grpcFrame(header(slot)));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks.map(({ slot, transactions }) => [slot, transactions])).toEqual([
      [11n, []],
      [12n, []],
    ]);
  });

  it('reads the owner, mint and amounts of a token payment', async () => {
    serve(0, (stream) => {
      stream.write(grpcFrame(header(536_244_985n)));
      stream.write(grpcFrame(RECORDED_TOKEN_TRANSACTION));
      stream.write(grpcFrame(header(536_244_986n)));
      finishResponse(stream, 0);
    });

    await subscribe();

    const token = {
      accountIndex: 2,
      mint: 'G9LFthhBf4pZC2Fawpoyod3drnFpt3N88CwdapZJQhT5',
      owner: 'EZyQ63x2umdARZ1j8n2vMQYrZuMxQBno1AbtvVifVakY',
      program: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA',
    };
    expect(blocks[0]?.transactions).toMatchObject([
      {
        failed: false,
        preTokenBalances: [{ ...token, amount: 0n }],
        postTokenBalances: [{ ...token, amount: 400_000_000n }],
      },
    ]);
  });

  it('marks a failed transaction', async () => {
    serve(0, (stream) => {
      stream.write(grpcFrame(header(536_245_250n)));
      stream.write(grpcFrame(RECORDED_FAILED_TRANSACTION));
      stream.write(grpcFrame(header(536_245_251n)));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks[0]?.transactions).toMatchObject([{ failed: true }]);
  });

  it('gives up on a provider that sends a block without its time', async () => {
    const untimed = SubscribeUpdate.fromBinary(RECORDED_BLOCK_META).update;
    if (untimed.oneofKind !== 'blockMeta') throw new Error('Expected a block header');
    delete untimed.blockMeta.blockTime;
    serve(0, (stream) => {
      stream.write(grpcFrame(header(SWEEP_SLOT - 1n)));
      stream.write(grpcFrame(encodeUpdate(untimed)));
      finishResponse(stream, 0);
    });

    await expect(subscribe()).rejects.toThrow('came without its time');
    expect(blocks).toEqual([]);
  });

  it('gives up on a provider that stays silent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const opened: number[] = [];
    for (const index of [0, 1]) {
      serve(index, () => {
        opened.push(index);
      });
    }

    const done = expect(subscribe()).rejects.toThrow('silent');
    for (const index of [0, 1]) {
      while (!opened.includes(index)) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(16_000);
    }
    await done;
  });

  it('lists writable, then read-only lookup table addresses after the static keys', async () => {
    const recorded = recordedTransaction();
    const { meta } = recorded.transaction.transaction ?? {};
    meta?.loadedWritableAddresses.push(new Uint8Array(32).fill(1));
    meta?.loadedReadonlyAddresses.push(new Uint8Array(32).fill(2));
    serve(0, (stream) => {
      stream.write(grpcFrame(header(SWEEP_SLOT - 1n)));
      stream.write(grpcFrame(encodeUpdate(recorded)));
      stream.write(grpcFrame(RECORDED_BLOCK_META));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks[0]?.transactions[0]?.accountKeys.slice(5)).toEqual([
      RECORDED_PROGRAM,
      '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi',
      '8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR',
    ]);
  });

  it('fails when a transaction arrives after its block was delivered', async () => {
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        stream.write(grpcFrame(header(SWEEP_SLOT - 1n)));
        stream.write(grpcFrame(RECORDED_BLOCK_META));
        stream.write(grpcFrame(RECORDED_TRANSACTION));
      });
    }

    await expect(subscribe()).rejects.toThrow('after its block');
  });

  it('fails when a block comes after a later one', async () => {
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        for (const slot of [420n, 422n, 421n]) stream.write(grpcFrame(header(slot)));
      });
    }

    await expect(subscribe()).rejects.toThrow('421 came after 422');
  });

  it('keeps the transactions of two slots that arrive mixed apart', async () => {
    const next = recordedTransaction();
    next.transaction.slot = SWEEP_SLOT + 1n;
    serve(0, (stream) => {
      stream.write(grpcFrame(header(SWEEP_SLOT - 1n)));
      stream.write(grpcFrame(RECORDED_TRANSACTION));
      stream.write(grpcFrame(encodeUpdate(next)));
      stream.write(grpcFrame(RECORDED_BLOCK_META));
      stream.write(grpcFrame(header(SWEEP_SLOT + 1n)));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks.map(({ slot, transactions }) => [slot, transactions.length])).toEqual([
      [SWEEP_SLOT, 1],
      [SWEEP_SLOT + 1n, 1],
    ]);
  });

  it('fails when a block names itself as its parent', async () => {
    const meta = SubscribeUpdate.fromBinary(RECORDED_BLOCK_META).update;
    if (meta.oneofKind !== 'blockMeta') throw new Error('Expected a block header');
    meta.blockMeta.parentSlot = meta.blockMeta.slot;
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        stream.write(grpcFrame(encodeUpdate(meta)));
      });
    }

    await expect(subscribe()).rejects.toThrow('names a parent that is not before it');
  });

  it('fails when the provider only pings and sends no blocks', async () => {
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now');
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        clock.mockReturnValue(startedAt + 60_000 * (index + 1));
        stream.write(grpcFrame(encodeUpdate({ oneofKind: 'ping', ping: {} })));
      });
    }

    await expect(subscribe()).rejects.toThrow('no Solana block');
    clock.mockRestore();
  });

  it('accepts a ping after the block timeout while blocks keep coming', async () => {
    const startedAt = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(startedAt);
    serve(0, (stream) => {
      onRequest(stream, ({ ping }) => {
        if (ping !== undefined) {
          finishResponse(stream, 0);
          return;
        }
        stream.write(grpcFrame(header(420n)));
        setTimeout(() => {
          clock.mockReturnValue(startedAt + 10_000);
          stream.write(grpcFrame(header(421n)));
        }, 20);
        setTimeout(() => {
          clock.mockReturnValue(startedAt + 20_000);
          stream.write(grpcFrame(encodeUpdate({ oneofKind: 'ping', ping: {} })));
        }, 40);
      });
    });

    await subscribe(420n);

    expect(blocks.map(({ slot }) => slot)).toEqual([421n]);
    clock.mockRestore();
  });

  it('fails when a token balance has no amount', async () => {
    const recorded = recordedTransaction();
    recorded.transaction.transaction?.meta?.postTokenBalances.push({
      accountIndex: 1,
      mint: 'mint',
      owner: 'owner',
      programId: 'program',
      uiTokenAmount: { amount: '' },
    });
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        stream.write(grpcFrame(encodeUpdate(recorded)));
      });
    }

    await expect(subscribe()).rejects.toThrow('has no amount');
  });

  it('keeps the transactions of a slot whose block never came out of the next block', async () => {
    const abandoned = recordedTransaction();
    abandoned.transaction.slot = SWEEP_SLOT - 1n;
    serve(0, (stream) => {
      stream.write(grpcFrame(header(SWEEP_SLOT - 2n)));
      stream.write(grpcFrame(encodeUpdate(abandoned)));
      stream.write(grpcFrame(RECORDED_TRANSACTION));
      stream.write(grpcFrame(RECORDED_BLOCK_META));
      finishResponse(stream, 0);
    });

    await subscribe();

    expect(blocks.map(({ transactions }) => transactions.length)).toEqual([1]);
  });

  it.each([
    ['is not kept any more', 11, 'broadcast from 420 is not available'],
    ['cannot be asked for', 13, 'from_slot is not supported'],
  ])('starts at the present when the slot %s', async (_name, status, detail) => {
    const asked: (bigint | undefined)[] = [];
    serve(0, (stream, call) => {
      onRequest(stream, ({ fromSlot }) => {
        asked.push(fromSlot);
        if (call === 0) {
          finishResponse(stream, status, detail);
          return;
        }
        stream.write(grpcFrame(header(900n)));
        stream.write(grpcFrame(header(901n)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    expect(asked).toEqual([420n, undefined]);
    expect(blocks.map(({ slot }) => slot)).toEqual([901n]);
  });

  it('delivers only the blocks after the one it resumes from', async () => {
    serve(0, (stream) => {
      for (const slot of [419n, 420n, 421n]) stream.write(grpcFrame(header(slot)));
      finishResponse(stream, 0);
    });

    await subscribe(420n);

    expect(blocks.map(({ slot }) => slot)).toEqual([421n]);
  });

  it('leaves out the first block when the provider ignores the slot to resume from', async () => {
    serve(0, (stream) => {
      for (const slot of [450n, 451n]) stream.write(grpcFrame(header(slot)));
      finishResponse(stream, 0);
    });

    await subscribe(420n);

    expect(blocks.map(({ slot }) => slot)).toEqual([451n]);
  });

  it('moves to the next provider when one ends the stream without sending anything', async () => {
    serve(0, (stream) => {
      finishResponse(stream, 0);
    });
    serve(1, (stream) => {
      for (const slot of [420n, 421n]) stream.write(grpcFrame(header(slot)));
      finishResponse(stream, 0);
    });

    await subscribe(420n);

    expect(blocks.map(({ slot }) => slot)).toEqual([421n]);
  });

  it('does not try a provider twice when it is down rather than unable to resume', async () => {
    let calls = 0;
    const [first] = servers;
    if (first === undefined) throw new RangeError('No first server');
    first.handle = (stream) => {
      calls += 1;
      stream.respond({ ':status': 429 }, { endStream: true });
    };
    serve(1, (stream) => {
      stream.write(grpcFrame(header(420n)));
      finishResponse(stream, 0);
    });

    await subscribe(420n);

    expect(calls).toBe(1);
  });

  it('resumes at the next provider after the last block it delivered', async () => {
    const asked: (bigint | undefined)[] = [];
    serve(0, (stream) => {
      for (const slot of [9n, 10n, 11n]) stream.write(grpcFrame(header(slot)));
      setTimeout(() => {
        finishResponse(stream, 14, 'restarting');
      }, 30);
    });
    serve(1, (stream) => {
      onRequest(stream, ({ fromSlot }) => {
        asked.push(fromSlot);
        for (const slot of [11n, 12n]) stream.write(grpcFrame(header(slot)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(9n);

    expect(asked).toEqual([11n]);
    expect(blocks.map(({ slot }) => slot)).toEqual([10n, 11n, 12n]);
  });

  it('fails when a provider leaves out inner instructions', async () => {
    const recorded = recordedTransaction();
    const { meta } = recorded.transaction.transaction ?? {};
    if (meta !== undefined) meta.innerInstructionsNone = true;
    for (const index of [0, 1]) {
      serve(index, (stream) => {
        stream.write(grpcFrame(encodeUpdate(recorded)));
      });
    }

    await expect(subscribe()).rejects.toThrow('without inner instructions');
  });

  it('tells which blocks the provider picked before it knew an added account', async () => {
    refreshAccounts = () => {
      if (blocks.length === 1) accounts.add(FIRST);
      return Promise.resolve();
    };
    const behind = [421n, 422n, 423n, 424n, 425n];
    serve(0, (stream) => {
      onRequest(stream, ({ ping }) => {
        if (ping === undefined && stream.writableLength === 0 && blocks.length === 0) {
          for (const slot of behind.slice(0, 3)) stream.write(grpcFrame(header(slot - 1n)));
          return;
        }
        if (ping === undefined) return;
        stream.write(grpcFrame(header(423n)));
        stream.write(grpcFrame(encodeUpdate({ oneofKind: 'pong', pong: { id: ping.id } })));
        for (const slot of behind.slice(3)) stream.write(grpcFrame(header(slot)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    expect(blocks.map(({ slot, filterIsBehind }) => [slot, filterIsBehind])).toEqual([
      [421n, false],
      [422n, true],
      [423n, true],
      [424n, true],
      [425n, false],
    ]);
  });

  it('counts a block as behind when its transactions came before the answer', async () => {
    refreshAccounts = () => {
      if (blocks.length === 0) accounts.add(FIRST);
      return Promise.resolve();
    };
    const early = recordedTransaction();
    early.transaction.slot = 423n;
    serve(0, (stream) => {
      onRequest(stream, ({ ping }) => {
        if (ping === undefined && blocks.length === 0) {
          for (const slot of [420n, 421n]) stream.write(grpcFrame(header(slot)));
        }
        if (ping === undefined) return;
        stream.write(grpcFrame(encodeUpdate(early)));
        stream.write(grpcFrame(encodeUpdate({ oneofKind: 'pong', pong: { id: ping.id } })));
        for (const slot of [422n, 423n, 424n]) stream.write(grpcFrame(header(slot)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    expect(blocks.map(({ filterIsBehind }) => filterIsBehind)).toEqual([true, true, true, false]);
  });

  it('keeps waiting when another account was added before the answer', async () => {
    refreshAccounts = () => {
      if (blocks.length === 0) accounts.add(FIRST);
      return Promise.resolve();
    };
    let isAnswered = false;
    serve(0, (stream) => {
      onRequest(stream, ({ ping }) => {
        if (ping === undefined && blocks.length === 0) {
          for (const slot of [420n, 421n]) stream.write(grpcFrame(header(slot)));
        }
        if (ping === undefined || isAnswered) return;
        isAnswered = true;
        accounts.add(SECOND);
        stream.write(grpcFrame(encodeUpdate({ oneofKind: 'pong', pong: { id: ping.id } })));
        for (const slot of [422n, 423n, 424n]) stream.write(grpcFrame(header(slot)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    expect(blocks.map(({ filterIsBehind }) => filterIsBehind)).toEqual([true, true, true, true]);
  });

  it('keeps waiting when the provider answers an older ping', async () => {
    refreshAccounts = () => {
      if (blocks.length === 0) accounts.add(FIRST);
      return Promise.resolve();
    };
    serve(0, (stream) => {
      onRequest(stream, ({ ping }) => {
        if (ping === undefined && blocks.length === 0) {
          for (const slot of [420n, 421n]) stream.write(grpcFrame(header(slot)));
        }
        if (ping === undefined) return;
        stream.write(grpcFrame(encodeUpdate({ oneofKind: 'pong', pong: { id: 1 } })));
        for (const slot of [422n, 423n]) stream.write(grpcFrame(header(slot)));
        finishResponse(stream, 0);
      });
    });

    await subscribe(420n);

    expect(blocks.map(({ filterIsBehind }) => filterIsBehind)).toEqual([true, true, true]);
  });

  it('answers a ping', async () => {
    let answer: SubscribeRequestMessage | undefined;
    serve(0, (stream) => {
      onRequest(stream, (request) => {
        if (request.ping === undefined) {
          stream.write(grpcFrame(encodeUpdate({ oneofKind: 'ping', ping: {} })));
        } else {
          answer = request;
          finishResponse(stream, 0);
        }
      });
    });

    await subscribe();

    expect(answer).toEqual({ transactions: {}, blocksMeta: {}, ping: { id: 1 } });
  });

  describe('accounts', () => {
    it('never asks for every transaction when there are none', async () => {
      accounts = new AccountFilter();
      let request: SubscribeRequestMessage | undefined;
      serve(0, (stream) => {
        onRequest(stream, (received) => {
          request = received;
          stream.write(grpcFrame(header(420n)));
          finishResponse(stream, 0);
        });
      });

      await subscribe();

      expect(request?.transactions).toEqual({});
      expect(Object.keys(request?.blocksMeta ?? {})).toHaveLength(1);
    });

    it('sends accounts added close together in one update of the open stream', async () => {
      const requests: SubscribeRequestMessage[] = [];
      serve(0, (stream) => {
        onRequest(stream, (request) => {
          if (request.ping !== undefined) return;
          requests.push(request);
          if (requests.length === 1) {
            accounts.add(FIRST);
            accounts.add(SECOND);
          }
        });
      });

      const done = subscribe(420n);
      await eventually(() => {
        expect(requests).toHaveLength(2);
      });
      await new Promise((resolve) => setTimeout(resolve, 150));
      controller.abort();
      await done;

      expect(requests).toHaveLength(2);
      const expected = new AccountFilter(20);
      for (const address of [RECORDED_PROGRAM, SYSTEM_PROGRAM, FIRST, SECOND])
        expected.add(address);
      const sent = requests[1]?.transactions['deposits0']?.cuckooAccountInclude?.data ?? [];
      expect([...sent]).toEqual([...(expected.toMessages()[0]?.data ?? [])]);
      expect(requests[1]?.fromSlot).toBeUndefined();
    });

    it('sends every table of a filter that has grown', async () => {
      accounts = new AccountFilter(1);
      for (let seed = 1; seed <= 12; seed += 1) {
        accounts.add(base58.encode(new Uint8Array(32).fill(seed)));
      }
      let request: SubscribeRequestMessage | undefined;
      serve(0, (stream) => {
        onRequest(stream, (received) => {
          request = received;
          stream.write(grpcFrame(header(420n)));
          finishResponse(stream, 0);
        });
      });

      await subscribe();

      const sent = Object.values(request?.transactions ?? {}).map(({ cuckooAccountInclude }) => [
        ...(cuckooAccountInclude?.data ?? []),
      ]);
      expect(sent.length).toBeGreaterThan(1);
      expect(sent).toEqual(accounts.toMessages().map(({ data }) => [...data]));
    });

    it('stops following accounts once the stream is over', async () => {
      serve(0, (stream) => {
        stream.write(grpcFrame(header(420n)));
        finishResponse(stream, 0);
      });
      await subscribe();
      const read = vi.spyOn(accounts, 'toMessages');

      accounts.add(FIRST);
      await new Promise((resolve) => setTimeout(resolve, 150));

      expect(read).not.toHaveBeenCalled();
    });

    it('gives a large filter time to upload', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      accounts = new AccountFilter(1_600_000);
      accounts.add(FIRST);
      const streams: ServerHttp2Stream[] = [];
      serve(0, (stream) => {
        onRequest(stream, () => {
          streams.push(stream);
        });
      });

      const done = subscribe(420n);
      while (streams.length === 0) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(17_000);
      for (const slot of [420n, 421n]) streams[0]?.write(grpcFrame(header(slot)));
      if (streams[0] !== undefined) finishResponse(streams[0], 0);
      await done;

      expect(blocks).toHaveLength(1);
    });

    it('sends an account without a wait when the last update was long ago', async () => {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      accounts = new AccountFilter(400_000);
      accounts.add(FIRST);
      let requests = 0;
      serve(0, (stream) => {
        onRequest(stream, ({ ping }) => {
          if (ping === undefined) requests += 1;
        });
      });

      const done = subscribe();
      while (requests < 1) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(5_000);
      accounts.add(SECOND);
      await vi.advanceTimersByTimeAsync(100);
      while (requests < 2) await new Promise(setImmediate);
      controller.abort();
      await done;

      expect(requests).toBe(2);
    });

    it('lets one update of a large filter arrive before it sends the next', async () => {
      vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] });
      accounts = new AccountFilter(400_000);
      accounts.add(RECORDED_PROGRAM);
      const encode = vi.spyOn(accounts, 'toMessages');
      const streams: ServerHttp2Stream[] = [];
      serve(0, (stream) => {
        streams.push(stream);
      });
      const done = subscribe();
      while (streams.length === 0) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(5_000);
      accounts.add(FIRST);
      await vi.advanceTimersByTimeAsync(100);
      expect(encode).toHaveBeenCalledTimes(2);

      accounts.add(SECOND);
      await vi.advanceTimersByTimeAsync(1_500);
      expect(encode).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(encode).toHaveBeenCalledTimes(3);

      controller.abort();
      await done;
    });
  });
});
