import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evmAnswers } from '../../../../test/api-nodes.js';
import {
  SEPOLIA,
  WALLET,
  bodyOf,
  openRegistry,
  startApi,
  type TestApi,
} from '../../../../test/api.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { providerAt, rpcConfigOf } from '../../../../test/provider-at.js';

const SDK_GIVES_UP_AFTER_MS = 10_000;

describe('while the first node of a network does not answer', () => {
  let hanging: JsonRpcTestServer;
  let working: JsonRpcTestServer;
  let api: TestApi;

  beforeEach(async () => {
    [hanging, working] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
    hanging.delayMs = 60_000;
    working.answers = evmAnswers(SEPOLIA);
    const providers = [providerAt(hanging.url), providerAt(working.url, { name: 'working' })];
    api = await startApi(
      { RPC_CONFIG_JSON: rpcConfigOf({ [SEPOLIA]: providers }) },
      openRegistry([SEPOLIA]),
    );
  });

  afterEach(async () => {
    await api.close();
    hanging.close();
    working.close();
  });

  it('a payment is created before the SDK gives up', { timeout: 60_000 }, async () => {
    const startedAt = performance.now();

    await bodyOf(
      api.anonymous.post('/v2/payments', {
        network: 'base-sepolia',
        asset: 'USDC',
        amount: '25000000',
        destination: WALLET,
      }),
      201,
    );

    expect(performance.now() - startedAt).toBeLessThan(SDK_GIVES_UP_AFTER_MS / 2);
  });
});
