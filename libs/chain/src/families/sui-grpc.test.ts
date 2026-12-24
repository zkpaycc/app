import { expect, it, vi } from 'vitest';
import { startGrpcServer, startResponse } from '../../../../test/grpc-server.js';
import { RpcProviderPool } from '../provider-pool.js';
import { SuiGrpcPoolClient } from './sui-grpc.js';

it('gives up on a Sui checkpoint stream that stays silent', async () => {
  const server = await startGrpcServer();
  const client = new SuiGrpcPoolClient(
    new RpcProviderPool({
      network: 'sui:testnet',
      providers: [
        {
          name: 'silent',
          url: server.url,
          transport: 'grpc',
          capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 },
        },
      ],
    }),
  );
  const opened: string[] = [];
  server.handle = (stream) => {
    startResponse(stream);
    opened.push('stream');
  };
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });

  const done = expect(
    client.subscribeCheckpoints(new AbortController().signal, () => Promise.resolve()),
  ).rejects.toThrow('silent for 30000 ms');
  while (opened.length === 0) await new Promise(setImmediate);
  await vi.advanceTimersByTimeAsync(30_000);
  await done;

  vi.useRealTimers();
  client.close();
  await server.close();
});
