import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { call, type Api, type Json } from './api.js';

const DASHBOARD = 'https://app.zkpay.cc';

export interface MerchantAccount {
  readonly id: string;
  readonly testKey: string;
  readonly secrets: readonly string[];
  addWebhookEndpoint(url: string): Promise<void>;
}

export interface Destination {
  readonly family: string;
  readonly destination: string;
}

export async function openAccount(
  api: Api,
  destinations: readonly Destination[],
): Promise<MerchantAccount> {
  const owner = await signIn(api);
  const { id } = await owner.post<{ id: string }>('/v2/merchants', { display_name: 'Coffee & Co' });
  const { api_keys: keys } = await owner.postSigned<{
    api_keys: { key: string; test_mode: boolean }[];
  }>('/v2/merchants/me/onboarding', 'onboarding.setup', {
    destinations,
    create_starter_keys: true,
  });
  const testKey = keys.find((key) => key.test_mode)?.key;
  if (testKey === undefined) throw new Error('The new account has no test key');
  return {
    id,
    testKey,
    secrets: [owner.token, ...keys.map(({ key }) => key)],
    addWebhookEndpoint: async (url) => {
      await owner.postSigned('/v2/webhook-endpoints', 'webhook_endpoint.create', { url });
    },
  };
}

async function signIn(api: Api) {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const headers = { origin: DASHBOARD };
  const { nonce } = await call<{ nonce: string }>(api, '/v2/auth/nonce', { headers });
  const message = createSiweMessage({
    address: wallet.address,
    chainId: 8453,
    domain: new URL(DASHBOARD).host,
    nonce,
    uri: DASHBOARD,
    version: '1',
    issuedAt: new Date(),
  });
  const signature = await wallet.signMessage({ message });
  const { token } = await call<{ token: string }>(api, '/v2/auth/session', {
    headers,
    body: { family: 'eip155', message, signature },
  });
  const post = <T>(path: string, body: Json): Promise<T> =>
    call(api, path, { headers: { ...headers, authorization: `Bearer ${token}` }, body });
  return {
    token,
    post,
    postSigned: async <T>(path: string, action: string, params: Json): Promise<T> => {
      const challenge = await post<{ nonce: string; text: string }>('/v2/auth/actions', {
        action,
        params,
      });
      return post(path, {
        ...params,
        action_nonce: challenge.nonce,
        action_signature: await wallet.signMessage({ message: challenge.text }),
      });
    },
  };
}
