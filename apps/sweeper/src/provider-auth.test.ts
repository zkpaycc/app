import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { RpcProviderPool, type ProviderEntry } from '@app/chain';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { jsonRpcPost } from './executors/evm.js';
import { broadcastSolanaWireTx } from './executors/solana.js';
import { createDefaultSuiSweepGrpcClient } from './executors/sui.js';

describe('sweeper requests to a provider with auth', () => {
  let server: Server;
  let received: IncomingHttpHeaders[];
  let provider: ProviderEntry;

  beforeEach(async () => {
    received = [];
    server = createServer((req, res) => {
      received.push(req.headers);
      res.setHeader('content-type', 'application/json');
      res.end('{"jsonrpc":"2.0","id":1,"result":"signature"}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    provider = {
      name: 'paid',
      url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
      transport: 'json-rpc',
      headers: { 'x-api-key': 'secret-key' },
      capabilities: { trace: false, archive: false, maxLogRange: 2_000, maxOrList: 200 },
    };
  });

  afterEach(() => {
    server.close();
  });

  it('carry the key on a Solana broadcast, which skips gRPC providers', async () => {
    const pool = new RpcProviderPool({
      network: 'solana:devnet',
      providers: [{ ...provider, name: 'stream', transport: 'grpc' }, provider],
    });

    await expect(broadcastSolanaWireTx(pool, 'AQ==')).resolves.toBe('signature');

    expect(received.map((headers) => headers['x-api-key'])).toEqual(['secret-key']);
  });

  it('carry the key on an EVM call', async () => {
    await expect(jsonRpcPost(provider, 'eth_sendRawTransaction', ['0x'])).resolves.toBe('signature');

    expect(received.map((headers) => headers['x-api-key'])).toEqual(['secret-key']);
  });

  it('carry the key on Sui gRPC calls', async () => {
    const client = createDefaultSuiSweepGrpcClient(provider, 'sui:testnet');

    await client.getReferenceGasPrice().catch(() => undefined);

    expect(received.map((headers) => headers['x-api-key'])).toEqual(['secret-key']);
  });
});
