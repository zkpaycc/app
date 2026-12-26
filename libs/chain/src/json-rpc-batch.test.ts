import { expect, it } from 'vitest';
import { RpcProviderPool } from './provider-pool.js';

const respond = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status }));

it('keeps each answer of a node that takes no batches, its refusals too', async () => {
  const refusal = { code: 3, message: 'execution reverted', data: '0x08c379a0' };
  const pool = new RpcProviderPool({
    network: 'eip155:8453',
    jitterMs: 0,
    providers: [
      {
        name: 'node',
        url: 'https://node.example',
        capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 },
      },
    ],
    fetchFn: (_url, init) => {
      const request: unknown = JSON.parse(init?.body as string);
      if (Array.isArray(request)) return respond(400, { error: { message: 'too many calls' } });
      const { method } = request as { readonly method: string };
      return method === 'eth_call'
        ? respond(400, { error: refusal })
        : respond(200, { result: '0x1' });
    },
  });

  const { results } = await pool.jsonRpcBatch(
    [
      { method: 'eth_call', params: [] },
      { method: 'eth_gasPrice', params: [] },
    ],
    { methodClass: 'block' },
  );

  expect(results).toEqual([
    { ok: false, error: refusal },
    { ok: true, result: '0x1' },
  ]);
});
