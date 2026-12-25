import type { Server } from 'node:http';
import request from 'supertest';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';

export const DASHBOARD_ORIGIN = 'https://app.zkpay.cc';
export const WALLET = `0x${'11'.repeat(20)}`;

export type Body = Readonly<Record<string, unknown>>;

export interface Caller {
  readonly get: (path: string) => request.Test;
  readonly post: (path: string, body?: Body) => request.Test;
  readonly patch: (path: string, body?: Body) => request.Test;
  readonly delete: (path: string) => request.Test;
  readonly options: (path: string) => request.Test;
}

export type ActionSignature = Readonly<Record<'action_nonce' | 'action_signature', string>>;

export type TestWallet = Pick<PrivateKeyAccount, 'address' | 'signMessage'>;

export interface SignInPlace {
  readonly origin?: string;
  readonly chainId?: number;
}

export interface TestSession extends Caller {
  readonly account: TestWallet;
  readonly token: string;
  sign(action: string, params: Body): Promise<ActionSignature>;
}

export interface TestMerchant {
  readonly id: string;
  readonly owner: TestSession;
  readonly testKey: Caller;
  readonly liveKey: Caller;
  readonly destinationIds: readonly string[];
}

export interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly param?: string;
  readonly details?: Body;
}

/** Calls the API as nobody in particular, as a wallet that signed in, or as a merchant. */
export class ApiCallers {
  readonly anonymous: Caller;

  constructor(private readonly server: Server) {
    this.anonymous = this.withHeaders({});
  }

  withHeaders(headers: Readonly<Record<string, string>>): Caller {
    const send =
      (method: keyof Caller) =>
      (path: string, body?: Body): request.Test => {
        const sent = request(this.server)[method](path).set(headers);
        return body === undefined ? sent : sent.send(body);
      };
    return {
      get: send('get'),
      post: send('post'),
      patch: send('patch'),
      delete: send('delete'),
      options: send('options'),
    };
  }

  async signIn(
    account: TestWallet = privateKeyToAccount(generatePrivateKey()),
    { origin = DASHBOARD_ORIGIN, chainId = 8453 }: SignInPlace = {},
  ): Promise<TestSession> {
    const site = this.withHeaders({ Origin: origin });
    const { nonce } = await bodyOf<{ nonce: string }>(site.get('/v2/auth/nonce'), 200);
    const message = createSiweMessage({
      address: account.address,
      chainId,
      domain: new URL(origin).host,
      nonce,
      uri: origin,
      version: '1',
      issuedAt: new Date(),
    });
    const signature = await account.signMessage({ message });
    const { token } = await bodyOf<{ token: string }>(
      site.post('/v2/auth/session', { family: 'eip155', message, signature }),
      200,
    );
    const session = this.withHeaders({ Origin: origin, Authorization: `Bearer ${token}` });
    return {
      ...session,
      account,
      token,
      sign: (action, params) => signAction(session, account, action, params),
    };
  }

  async openMerchant(wallets: readonly string[] = [WALLET]): Promise<TestMerchant> {
    const owner = await this.signIn();
    const { id } = await bodyOf<{ id: string }>(
      owner.post('/v2/merchants', { display_name: 'Acme Ltd' }),
      201,
    );
    const setup = {
      destinations: wallets.map((destination) => ({ family: 'eip155', destination })),
      create_starter_keys: true,
    };
    const { destinations, api_keys: keys } = await bodyOf<{
      destinations: { id: string }[];
      api_keys: { key: string; test_mode: boolean }[];
    }>(
      owner.post('/v2/merchants/me/onboarding', {
        ...setup,
        ...(await owner.sign('onboarding.setup', setup)),
      }),
      201,
    );
    const keyOf = (testMode: boolean): Caller =>
      this.withHeaders({
        Authorization: `Bearer ${keys.find((key) => key.test_mode === testMode)?.key ?? ''}`,
      });
    return {
      id,
      owner,
      testKey: keyOf(true),
      liveKey: keyOf(false),
      destinationIds: destinations.map((destination) => destination.id),
    };
  }

  async addStaff({ owner }: TestMerchant, account?: TestWallet): Promise<TestSession> {
    const staff = await this.signIn(account);
    const params = { family: 'eip155', address: staff.account.address, role: 'staff' };
    const { invite } = await bodyOf<{ invite: { id: string } }>(
      owner.post('/v2/merchants/me/wallets', {
        ...params,
        ...(await owner.sign('wallet.link', params)),
      }),
      201,
    );
    const { text } = await bodyOf<{ text: string }>(
      staff.get(`/v2/wallet-invites/${invite.id}`),
      200,
    );
    const signature = await staff.account.signMessage({ message: text });
    await bodyOf(staff.post(`/v2/wallet-invites/${invite.id}/accept`, { signature }), 201);
    return staff;
  }
}

async function signAction(
  session: Caller,
  account: TestWallet,
  action: string,
  params: Body,
): Promise<ActionSignature> {
  const challenge = await bodyOf<{ nonce: string; text: string }>(
    session.post('/v2/auth/actions', { action, params }),
    200,
  );
  return {
    action_nonce: challenge.nonce,
    action_signature: await account.signMessage({ message: challenge.text }),
  };
}

/** The body of an answer, after checking its status. A wrong status shows the body it came with. */
export async function bodyOf<T>(
  sent: PromiseLike<request.Response>,
  status: number,
): Promise<T> {
  const answer = await sent;
  if (answer.status !== status) {
    throw new Error(`Expected ${String(status)}, got ${String(answer.status)}: ${answer.text}`);
  }
  return answer.body as T;
}

export async function refusalOf(
  sent: PromiseLike<request.Response>,
  status: number,
): Promise<Refusal> {
  const { error } = await bodyOf<{ error: Refusal }>(sent, status);
  return error;
}

export const inHeaders = ({ action_nonce: nonce, action_signature: signature }: ActionSignature) => ({
  'X-Zkpay-Action-Nonce': nonce,
  'X-Zkpay-Action-Signature': signature,
});
