import { once } from 'node:events';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { providerAt } from '../../../test/provider-at.js';
import { askJsonRpcBatch, callJsonRpc } from './json-rpc.js';
import type { ProviderEntry } from './rpc-config.js';
import {
  ContractCallError,
  NodeRefusedError,
  RateLimitedError,
  UnsupportedTransactionVersionError,
} from './rpc-errors.js';

describe('JSON-RPC', () => {
  let server: Server;
  let provider: ProviderEntry;
  let answer: { readonly status: number; readonly body: unknown };
  let asked: { readonly body: unknown; readonly key: unknown } | undefined;

  beforeEach(async () => {
    server = createServer((request, response) => {
      void json(request).then((body) => {
        asked = { body, key: request.headers['x-api-key'] };
        response.writeHead(answer.status);
        response.end(typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body));
      });
    });
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    provider = providerAt(`http://127.0.0.1:${String(port)}`, { headers: { 'x-api-key': 'key' } });
  });

  afterEach(() => {
    server.closeAllConnections();
    server.close();
  });

  describe('callJsonRpc', () => {
    const call = (status: number, body: unknown): Promise<unknown> => {
      answer = { status, body };
      return callJsonRpc(provider, 'eth_call', [1], AbortSignal.timeout(1_000));
    };

    it('returns what the node answers', async () => {
      expect(await call(200, { result: '0x1' })).toBe('0x1');
      expect(await call(200, { result: null })).toBeNull();
      expect(asked).toEqual({
        body: { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [1] },
        key: 'key',
      });
    });

    it.each([200, 400, 500])(
      'tells that the node refused the call, with HTTP %i',
      async (status) => {
        const refused = call(status, { error: { code: -32000, message: 'nonce too low' } });

        await expect(refused).rejects.toBeInstanceOf(NodeRefusedError);
        await expect(refused).rejects.toThrow('nonce too low');
      },
    );

    it.each([
      [3, 'execution reverted'],
      [-32000, 'out of gas'],
      [-32000, 'invalid opcode: INVALID'],
      [-32000, 'invalid jump destination'],
      [-32000, 'gas required exceeds allowance (100000)'],
      [-32003, 'out of gas: gas required exceeds: 100000'],
      [-32003, 'EVM error: InvalidFEOpcode'],
      [3, 'execution reverted: rate limit exceeded'],
    ])('tells that a contract failed, with error %i and "%s"', async (code, message) => {
      await expect(call(200, { error: { code, message } })).rejects.toEqual(
        new ContractCallError(message),
      );
    });

    it('classifies Solana unsupported transaction version (-32015) without matching unrelated -32015 errors', async () => {
      const unsupported = call(200, {
        error: {
          code: -32015,
          message: 'Transaction version (2) is not supported by the requesting client.',
        },
      });
      await expect(unsupported).rejects.toBeInstanceOf(UnsupportedTransactionVersionError);
      await expect(unsupported).rejects.toBeInstanceOf(NodeRefusedError);
      await expect(unsupported).rejects.not.toBeInstanceOf(ContractCallError);
      await expect(unsupported).rejects.not.toBeInstanceOf(RateLimitedError);

      const unrelated = call(200, {
        error: {
          code: -32015,
          message: 'VM execution error',
        },
      });
      await expect(unrelated).rejects.toBeInstanceOf(NodeRefusedError);
      await expect(unrelated).rejects.not.toBeInstanceOf(UnsupportedTransactionVersionError);
    });

    it('takes over a text of any length as one line of 500 characters', async () => {
      const message = `execution reverted: no\0thanks\n${'x'.repeat(100_000)}`;

      await expect(call(200, { error: { code: 3, message } })).rejects.toEqual(
        new ContractCallError(`execution reverted: no thanks ${'x'.repeat(470)}`),
      );
    });

    it.each([
      [429, {}],
      [200, { error: { code: 429, message: 'slow down' } }],
      [200, { error: { code: -32005, message: 'too many requests' } }],
      [200, { error: { code: -32011, message: 'request limit reached' } }],
    ])('tells that the provider limits us, with HTTP %i and %j', async (status, body) => {
      await expect(call(status, body)).rejects.toThrow(RateLimitedError);
    });

    it.each([
      [502, '<html>Bad gateway</html>', 'HTTP 502'],
      [401, { error: 'no key' }, 'HTTP 401'],
      [200, 'null', 'no result'],
      [200, {}, 'no result'],
      [200, { error: { code: -32603, message: 'Internal error' } }, 'Internal error'],
      [200, { error: { code: -32005, message: 'Node is behind by 42 slots' } }, 'behind by 42'],
      [200, { error: { code: -32011, message: 'No transaction history' } }, 'No transaction'],
    ])('is not an answer of the node: HTTP %i with %j', async (status, body, reason) => {
      const failed = call(status, body);

      await expect(failed).rejects.toThrow(reason);
      await expect(failed).rejects.not.toBeInstanceOf(NodeRefusedError);
      await expect(failed).rejects.not.toBeInstanceOf(RateLimitedError);
    });
  });

  describe('askJsonRpcBatch', () => {
    const calls = ['eth_call', 'eth_gasPrice'].map((method) => ({ method, params: [] }));
    const ask = (status: number, body: unknown): ReturnType<typeof askJsonRpcBatch> => {
      answer = { status, body };
      return askJsonRpcBatch(provider, calls, AbortSignal.timeout(1_000));
    };

    it('puts the answers in the order of the calls, refusals too', async () => {
      const error = { code: 3, message: 'execution reverted' };

      expect(
        await ask(200, [
          { id: 1, result: '0x1' },
          { id: 0, error: { ...error, data: '0x08c379a0' } },
        ]),
      ).toEqual([
        { ok: false, error },
        { ok: true, result: '0x1' },
      ]);
    });

    it.each([
      [400, { error: { code: -32600, message: 'too many calls' } }],
      [405, 'method not allowed'],
      [413, ''],
      [200, { error: { code: -32600, message: 'no batches' } }],
    ])('returns nothing when the provider takes no batches: HTTP %i with %j', async (status, body) => {
      expect(await ask(status, body)).toBeUndefined();
    });

    it.each([
      [200, [{ id: 0, result: '0x1' }], 'no result'],
      [200, { result: '0x1' }, 'without a list'],
      [503, 'busy', 'HTTP 503'],
    ])('fails without an answer to every call: HTTP %i with %j', async (status, body, reason) => {
      await expect(ask(status, body)).rejects.toThrow(reason);
    });

    it('fails when one of the calls is limited', async () => {
      const limited = { id: 1, error: { code: -32005, message: 'limit exceeded' } };

      await expect(ask(200, [{ id: 0, result: '0x1' }, limited])).rejects.toThrow(RateLimitedError);
    });
  });
});
