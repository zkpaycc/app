import { RpcProviderPool } from '@app/chain';
import { afterEach, expect, it, vi } from 'vitest';
import { broadcastSolanaWireTx } from './executors/solana.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('sends a transaction to the RPC nodes only, and reports why they refused it', async () => {
  const capabilities = { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 };
  const pool = new RpcProviderPool({
    network: 'solana:devnet',
    providers: [
      { name: 'node', url: 'https://node.example.com', transport: 'json-rpc', capabilities },
      { name: 'stream', url: 'https://stream.example.com', transport: 'grpc', capabilities },
    ],
  });
  const asked: string[] = [];
  vi.stubGlobal('fetch', (url: string) => {
    asked.push(url);
    return Promise.resolve(Response.json({ error: { message: 'Blockhash not found' } }));
  });

  await expect(broadcastSolanaWireTx(pool, 'AQ==')).rejects.toThrow('Blockhash not found');

  expect(asked).toEqual(['https://node.example.com']);
});
