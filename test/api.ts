import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApiRuntimeService, createApiNestApp } from '@app/api';
import { RegistryProvider } from '@app/chain';
import { parseApiConfig } from '@app/domain';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Eip155Reader } from '@zkpay/core';
import { getSnapshot, type Snapshot } from '@zkpay/registry';
import { schemeConstants } from '@zkpay/sdk/evm';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import { Redis } from 'ioredis';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import { numberToHex } from 'viem';
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { startJsonRpcServer, type JsonRpcTestServer } from './json-rpc-server.js';
import { openEmptyDatabase } from './payments.js';

export const DASHBOARD_ORIGIN = 'https://app.zkpay.cc';
export const SEPOLIA = 'eip155:84532';
export const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const SUI_TESTNET = 'sui:testnet';
export const WALLET = `0x${'11'.repeat(20)}`;
export const REFUSING_WALLET = `0x${'be'.repeat(20)}`;
export const UNREADABLE_WALLET = `0x${'dd'.repeat(20)}`;

const EVM_NETWORKS = ['eip155:1', 'eip155:56', 'eip155:8453', SEPOLIA];
const NETWORKS = [...EVM_NETWORKS, SOLANA_DEVNET, SUI_TESTNET];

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

export interface TestApi {
  readonly app: NestExpressApplication;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly runtime: ApiRuntimeService;
  readonly anonymous: Caller;
  withHeaders(headers: Readonly<Record<string, string>>): Caller;
  signIn(account?: TestWallet, from?: SignInPlace): Promise<TestSession>;
  openMerchant(wallets?: readonly string[]): Promise<TestMerchant>;
  addStaff(merchant: TestMerchant, account?: TestWallet): Promise<TestSession>;
  close(): Promise<void>;
}

export interface Refusal {
  readonly code: string;
  readonly message: string;
  readonly param?: string;
  readonly details?: Body;
}

export async function startApi(
  env: Readonly<Record<string, string>> = {},
  snapshot: Snapshot = openRegistry(),
): Promise<TestApi> {
  const folder = mkdtempSync(join(tmpdir(), 'zkpay-api-'));
  const registryPath = join(folder, 'registry.json');
  writeFileSync(registryPath, JSON.stringify(snapshot));

  const dataSource = await openEmptyDatabase();
  const redisUrl = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
  const redis = new Redis(redisUrl, { maxRetriesPerRequest: 1 });
  await redis.flushdb();
  const nodes = await startEvmNodes();

  const config = parseApiConfig({
    NODE_ENV: 'test',
    PORT: '0',
    DATABASE_URL: process.env['DATABASE_URL'],
    REDIS_URL: redisUrl,
    JWT_SECRET: 'a-secret-of-at-least-32-characters-for-tests',
    IP_HASH_PEPPER: 'b'.repeat(64),
    ENABLED_NETWORKS: NETWORKS.join(','),
    CORS_ORIGINS: DASHBOARD_ORIGIN,
    REGISTRY_OVERRIDE_PATH: registryPath,
    RPC_CONFIG_JSON: JSON.stringify({
      networks: Object.fromEntries(nodes.map(([network, { url }]) => [network, [{ name: 'local', url }]])),
    }),
    ...env,
  });
  const registry = new RegistryProvider({
    overridePath: registryPath,
    nodeEnv: 'test',
    enabledNetworks: config.enabledNetworks,
  });
  const runtime = new ApiRuntimeService({
    config,
    dataSource,
    redis,
    registry,
    readerOverrides: Object.fromEntries(
      NETWORKS.map((network) => [
        network,
        EVM_NETWORKS.includes(network) ? evmReader() : EMPTY_CHAIN_READER,
      ]),
    ),
    allowHttpWebhookLocalhost: true,
  });
  trustAnchor(runtime, 'solana', SOLANA_DEVNET);
  trustAnchor(runtime, 'sui', SUI_TESTNET);

  const app = await createApiNestApp(runtime);
  await app.listen(0, '127.0.0.1');

  const withHeaders = (headers: Readonly<Record<string, string>>): Caller => {
    const send =
      (method: keyof Caller) =>
      (path: string, body?: Body): request.Test => {
        const sent = request(app.getHttpServer())[method](path).set(headers);
        return body === undefined ? sent : sent.send(body);
      };
    return {
      get: send('get'),
      post: send('post'),
      patch: send('patch'),
      delete: send('delete'),
      options: send('options'),
    };
  };

  const signIn = async (
    account: TestWallet = privateKeyToAccount(generatePrivateKey()),
    { origin = DASHBOARD_ORIGIN, chainId = 8453 }: SignInPlace = {},
  ): Promise<TestSession> => {
    const site = withHeaders({ Origin: origin });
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
    const session = withHeaders({ Origin: origin, Authorization: `Bearer ${token}` });
    return {
      ...session,
      account,
      token,
      sign: async (action, params) => {
        const challenge = await bodyOf<{ nonce: string; text: string }>(
          session.post('/v2/auth/actions', { action, params }),
          200,
        );
        return {
          action_nonce: challenge.nonce,
          action_signature: await account.signMessage({ message: challenge.text }),
        };
      },
    };
  };

  const openMerchant = async (wallets: readonly string[] = [WALLET]): Promise<TestMerchant> => {
    const owner = await signIn();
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
      withHeaders({
        Authorization: `Bearer ${keys.find((key) => key.test_mode === testMode)?.key ?? ''}`,
      });
    return {
      id,
      owner,
      testKey: keyOf(true),
      liveKey: keyOf(false),
      destinationIds: destinations.map((destination) => destination.id),
    };
  };

  const addStaff = async ({ owner }: TestMerchant, account?: TestWallet): Promise<TestSession> => {
    const staff = await signIn(account);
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
  };

  return {
    app,
    dataSource,
    redis,
    runtime,
    anonymous: withHeaders({}),
    withHeaders,
    signIn,
    openMerchant,
    addStaff,
    close: async () => {
      await runtime.closeQueues();
      await app.close();
      await Promise.allSettled([redis.quit(), dataSource.destroy()]);
      for (const [, node] of nodes) node.close();
      rmSync(folder, { recursive: true, force: true });
    },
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

export const inHeaders = ({ action_nonce: nonce, action_signature: signature }: ActionSignature) => ({
  'X-Zkpay-Action-Nonce': nonce,
  'X-Zkpay-Action-Signature': signature,
});

export async function refusalOf(
  sent: PromiseLike<request.Response>,
  status: number,
): Promise<Refusal> {
  const { error } = await bodyOf<{ error: Refusal }>(sent, status);
  return error;
}

/** The api asks them about a signature that is not from the wallet's key. No contract takes one here. */
async function startEvmNodes(): Promise<(readonly [network: string, node: JsonRpcTestServer])[]> {
  return Promise.all(
    EVM_NETWORKS.map(async (network) => {
      const node = await startJsonRpcServer();
      node.answers = {
        eth_chainId: { result: numberToHex(Number(network.split(':')[1])) },
        eth_call: { result: '0x00' },
      };
      return [network, node] as const;
    }),
  );
}

const EMPTY_CHAIN_READER = {
  getGenesisHash: () => Promise.resolve('EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG'),
  getAccountInfo: (address: string) =>
    Promise.resolve(
      address === 'SysvarRent111111111111111111111111111111111'
        ? { lamports: 1n, data: Buffer.from('0f0a000000000000000000000000f03f32', 'hex') }
        : null,
    ),
  getObject: () => Promise.resolve(null),
};

/** Every wallet takes the native coin, except `REFUSING_WALLET`. `UNREADABLE_WALLET` fails to load. */
function evmReader(): Eip155Reader {
  return {
    getBalance: () => Promise.resolve(0n),
    getCode: () => Promise.resolve(new Uint8Array(0)),
    call: ({ stateOverride }) => {
      const probe = Object.values(stateOverride ?? {})[0]?.code ?? new Uint8Array(0);
      const code = Buffer.from(probe).toString('hex');
      if (code.includes(UNREADABLE_WALLET.slice(2))) return Promise.reject(new Error('RPC down'));
      return Promise.resolve(Uint8Array.of(code.includes(REFUSING_WALLET.slice(2)) ? 0 : 1));
    },
  };
}

export function openRegistry(): Snapshot {
  const { factory } = schemeConstants();
  const snapshot = getSnapshot();
  return {
    ...snapshot,
    schemeDeployments: snapshot.schemeDeployments.map((deployment) =>
      EVM_NETWORKS.includes(deployment.caip2)
        ? {
            ...deployment,
            status: 'active',
            anchor: factory,
            treasury: '0x000000000000000000000000000000000000dEaD',
            deployBlock: 1,
            deployTx: `0x${'11'.repeat(32)}`,
          }
        : deployment,
    ),
    assets: snapshot.assets.map((asset) => ({ ...asset, sweepThreshold: '100000' })),
  };
}

/** The SDK tests the on-chain contract check. Doing it here would need the whole deployed program. */
function trustAnchor(runtime: ApiRuntimeService, family: string, network: string): void {
  const anchor = anchorFromRegistry(runtime.registry.client.getSnapshot(), family, 1, network);
  const anchorHex = Buffer.from(anchor.anchor).toString('hex');
  runtime.verifiedAnchorCache.set(`${network}\0${family}/1\0${anchorHex}`, anchor);
}
