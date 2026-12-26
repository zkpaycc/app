import type { Response } from 'supertest';
import { createSiweMessage } from 'viem/siwe';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  DASHBOARD_ORIGIN,
  SEPOLIA,
  bodyOf,
  openRegistry,
  startApi,
  type TestApi,
} from '../../../../test/api.js';
import { startJsonRpcServer, type JsonRpcTestServer } from '../../../../test/json-rpc-server.js';
import { providerAt, rpcConfigOf } from '../../../../test/provider-at.js';

const CONTRACT_WALLET = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';

describe('signing in with a contract wallet', () => {
  let first: JsonRpcTestServer;
  let second: JsonRpcTestServer;
  let api: TestApi;

  beforeEach(async () => {
    [first, second] = await Promise.all([startJsonRpcServer(), startJsonRpcServer()]);
    const providers = [providerAt(first.url), providerAt(second.url, { name: 'second' })];
    api = await startApi(
      { RPC_CONFIG_JSON: rpcConfigOf({ [SEPOLIA]: providers }) },
      openRegistry([SEPOLIA]),
    );
  });

  afterEach(async () => {
    await api.close();
    first.close();
    second.close();
  });

  async function signIn(): Promise<Response> {
    const site = api.withHeaders({ Origin: DASHBOARD_ORIGIN });
    const { nonce } = await bodyOf<{ nonce: string }>(site.get('/v2/auth/nonce'), 200);
    const message = createSiweMessage({
      address: CONTRACT_WALLET,
      chainId: 84532,
      domain: new URL(DASHBOARD_ORIGIN).host,
      nonce,
      uri: DASHBOARD_ORIGIN,
      version: '1',
      issuedAt: new Date(),
    });
    const signature = `0x${'ab'.repeat(130)}`;
    return site.post('/v2/auth/session', { family: 'eip155', message, signature });
  }

  const answer = (result: string): JsonRpcTestServer['answers'] => ({
    eth_chainId: { result: '0x14a34' },
    eth_call: { result },
  });

  it('works while one provider that can ask the contract is up', async () => {
    first.refuse = () => ({ status: 503 });
    second.answers = answer('0x01');

    expect(await signIn()).toMatchObject({
      status: 200,
      body: { account: `${SEPOLIA}:${CONTRACT_WALLET.toLowerCase()}` },
    });
  });

  it('is refused when the contract does not take the signature', async () => {
    first.answers = answer('0x00');

    expect((await signIn()).status).toBe(401);
  });

  it('can be tried again when no provider is up', async () => {
    first.refuse = () => ({ status: 503 });
    second.refuse = () => ({ status: 503 });

    expect(await signIn()).toMatchObject({
      status: 503,
      headers: { 'retry-after': '5' },
      body: { error: { code: 'service_unavailable' } },
    });
  });
});
