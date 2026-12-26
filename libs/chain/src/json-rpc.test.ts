import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { callJsonRpc } from './json-rpc.js';
import type { ProviderEntry } from './provider-pool.js';
import { ContractCallError, NodeRefusedError, RateLimitedError } from './rpc-errors.js';

describe('callJsonRpc', () => {
  let server: Server;
  let provider: ProviderEntry;
  let answer: { readonly status: number; readonly body: string };
  let asked: unknown;

  beforeEach(async () => {
    server = createServer((request, response) => {
      void request
        .toArray()
        .then((chunks) => {
          asked = JSON.parse(Buffer.concat(chunks as Buffer[]).toString());
          response.writeHead(answer.status).end(answer.body);
        });
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    provider = {
      name: 'node',
      url: `http://127.0.0.1:${String(port)}`,
      capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 },
    };
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  const call = (status: number, body: unknown): Promise<unknown> => {
    answer = { status, body: typeof body === 'string' ? body : JSON.stringify(body) };
    return callJsonRpc(provider, 'eth_call', [1], AbortSignal.timeout(1_000));
  };

  it('returns what the node answers', async () => {
    expect(await call(200, { result: '0x1' })).toBe('0x1');
    expect(await call(200, { result: null })).toBeNull();
    expect(asked).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_call', params: [1] });
  });

  it.each([200, 400, 500])('tells that the node refused the call, with HTTP %i', async (status) => {
    const refused = call(status, { error: { code: -32000, message: 'nonce too low' } });

    await expect(refused).rejects.toBeInstanceOf(NodeRefusedError);
    await expect(refused).rejects.toThrow('nonce too low');
  });

  it('tells that a contract failed', async () => {
    await expect(call(200, { error: { code: 3, message: 'execution reverted' } })).rejects.toThrow(
      ContractCallError,
    );
  });

  it.each([
    [429, {}],
    [200, { error: { code: -32005, message: 'too many requests' } }],
  ])('tells that the provider limits us, with HTTP %i', async (status, body) => {
    await expect(call(status, body)).rejects.toThrow(RateLimitedError);
  });

  it.each([
    [502, '<html>Bad gateway</html>', 'HTTP 502'],
    [401, { error: 'no key' }, 'HTTP 401'],
    [200, 'null', 'no result'],
    [200, {}, 'no result'],
    [200, { error: { code: -32603, message: 'Internal error' } }, 'Internal error'],
  ])('is not an answer of the node: HTTP %i with %j', async (status, body, reason) => {
    const failed = call(status, body);

    await expect(failed).rejects.toThrow(reason);
    await expect(failed).rejects.not.toBeInstanceOf(NodeRefusedError);
  });
});
