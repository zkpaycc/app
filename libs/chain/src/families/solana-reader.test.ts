import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { providerAt } from '../../../../test/provider-at.js';
import { RpcProviderPool } from '../provider-pool.js';
import { createPoolSolanaReader } from './solana-reader.js';

const ADDRESS = '4vJ9JU1bJJE96FWSJKvHsmmFADCg4gpZQff4P3bkLKi';

describe('createPoolSolanaReader', () => {
  let first: JsonRpcTestServer;
  let second: JsonRpcTestServer;

  beforeEach(async () => {
    [first, second] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
  });

  afterEach(() => {
    first.close();
    second.close();
  });

  const readBalance = (): Promise<bigint> => {
    const providers = [
      providerAt('http://127.0.0.1:1', { name: 'stream', transport: 'grpc' }),
      providerAt(first.url, { name: 'first', headers: { 'x-api-key': 'key' } }),
      providerAt(second.url, { name: 'second' }),
    ];
    const pool = new RpcProviderPool({ network: 'solana:devnet', providers });
    return createPoolSolanaReader(pool).getBalance(ADDRESS);
  };

  it('asks the JSON-RPC nodes in their order, each with its key', async () => {
    second.answers = { getBalance: { result: { value: 7 } } };

    expect(await readBalance()).toBe(7n);
    expect([first, second].map(({ requests }) => requests[0]?.headers['x-api-key'])).toEqual([
      'key',
      undefined,
    ]);
  });

  it('tells what went wrong at the nodes, and does not blame one that only streams', async () => {
    const failed = readBalance();

    await expect(failed).rejects.toThrow('first: HTTP 502');
    await expect(failed).rejects.not.toThrow('stream');
  });
});
