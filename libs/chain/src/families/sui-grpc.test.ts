import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  startGrpcServer,
  startResponse,
  type GrpcTestServer,
} from '../../../../test/grpc-server.js';
import { providerAt } from '../../../../test/provider-at.js';
import { SuiNode } from '../../../../test/sui/sui-node.js';
import { RpcProviderPool } from '../provider-pool.js';
import type { SuiCheckpoint } from './sui-checkpoint.js';
import { SuiCheckpointClient } from './sui-grpc.js';

function clientOf(...urls: readonly string[]): SuiCheckpointClient {
  const providers = urls.map((url) => providerAt(url, { name: url, transport: 'grpc' }));
  return new SuiCheckpointClient(new RpcProviderPool({ network: 'sui:testnet', providers }));
}

describe('reading a checkpoint', () => {
  let first: SuiNode;
  let second: SuiNode;
  let client: SuiCheckpointClient;
  const read = (): Promise<SuiCheckpoint> => client.readCheckpoint(8n);

  beforeEach(async () => {
    first = await SuiNode.start();
    second = await SuiNode.start();
    client = clientOf(first.url, second.url);
  });

  afterEach(async () => {
    client.close();
    await first.close();
    await second.close();
  });

  it.each([
    ['lacks the checkpoint', () => undefined],
    [
      'leaves out its time',
      () => {
        first.addCheckpoint(8n, { summary: { previousDigest: 'digest-7' } });
      },
    ],
    [
      'sends another one',
      () => {
        first.addCheckpoint(9n);
        first.checkpoints.set(8n, first.checkpoints.get(9n) as never);
      },
    ],
  ])('asks the next node when one %s', async (_, prepare) => {
    prepare();
    second.addCheckpoint(8n);
    expect(await read()).toMatchObject({ sequenceNumber: 8n, digest: 'digest-8' });
  });

  it('refuses a checkpoint that no node has', async () => {
    await expect(read()).rejects.toThrow();
  });

  it('asks for the digest alone when that is all that is needed', async () => {
    first.addCheckpoint(8n);
    delete first.checkpoints.get(8n)?.digest;
    second.addCheckpoint(8n);

    expect(await client.readDigest(8n)).toBe('digest-8');
    expect(second.askedFields).toEqual([['sequence_number', 'digest']]);
  });
});

describe('subscribe', () => {
  let server: GrpcTestServer;
  let client: SuiCheckpointClient;

  beforeEach(async () => {
    server = await startGrpcServer();
    client = clientOf(server.url);
  });

  afterEach(async () => {
    vi.useRealTimers();
    client.close();
    await server.close();
  });

  it('gives up on a stream that stays silent', async () => {
    const opened: string[] = [];
    server.handle = (stream) => {
      startResponse(stream);
      opened.push('stream');
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

    const done = expect(
      client.subscribe(new AbortController().signal, () => Promise.resolve()),
    ).rejects.toThrow('silent for 30000 ms');
    while (opened.length === 0) await new Promise(setImmediate);
    await vi.advanceTimersByTimeAsync(30_000);
    await done;
  });
});
