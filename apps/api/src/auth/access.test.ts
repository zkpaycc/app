import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  bodyOf,
  startApi,
  type Caller,
  type TestApi,
  type TestMerchant,
  type TestSession,
} from '../../../../test/api.js';
import { buildOpenApiDocument } from '../openapi/generate.js';

const SOME_ID = '00000000-0000-4000-8000-000000000000';

const OPEN_TO_EVERYONE = [
  'GET /livez',
  'GET /readyz',
  'GET /v2/auth/nonce',
  'GET /v2/openapi.json',
  'GET /v2/payments/:id',
  'GET /v2/registry',
  'GET /v2/transfers',
  'POST /v2/auth/session',
  'POST /v2/payments',
];
const FOR_ANY_WALLET = [
  'DELETE /v2/auth/session',
  'GET /v2/wallet-invites/:id',
  'POST /v2/merchants',
  'POST /v2/wallet-invites/:id/accept',
];
const FOR_READING_KEYS = [
  'GET /v2/events',
  'GET /v2/events/:id',
  'GET /v2/exports',
  'GET /v2/forwards',
  'GET /v2/payments',
];
const FOR_WRITING_KEYS = ['POST /v2/payments/:id/resolution'];
const FOR_THE_TEAM = [
  'GET /v2/api-keys',
  'GET /v2/destinations',
  'GET /v2/destinations/changes',
  'GET /v2/merchant/settings',
  'GET /v2/merchants/me',
  'GET /v2/merchants/me/wallets',
  'GET /v2/webhook-endpoints',
  'POST /v2/webhook-endpoints/:id/ping',
];
const FOR_THE_OWNER = [
  'DELETE /v2/api-keys/:id',
  'DELETE /v2/merchants/me/wallets/:id',
  'DELETE /v2/webhook-endpoints/:id',
  'PATCH /v2/merchant/settings',
  'PATCH /v2/merchants/me',
  'PATCH /v2/webhook-endpoints/:id',
  'POST /v2/api-keys',
  'POST /v2/auth/actions',
  'POST /v2/destinations',
  'POST /v2/destinations/:id/retire',
  'POST /v2/events/:id/resend',
  'POST /v2/merchants/me/onboarding',
  'POST /v2/merchants/me/wallets',
  'POST /v2/webhook-endpoints',
];

interface ExpressApp {
  readonly router: {
    readonly stack: readonly {
      readonly route?: {
        readonly path: string;
        readonly methods: Readonly<Record<string, boolean>>;
      };
    }[];
  };
}

describe('who may call which route', () => {
  let api: TestApi;
  let merchant: TestMerchant;
  let staff: TestSession;

  beforeAll(async () => {
    api = await startApi();
    merchant = await api.openMerchant();
    staff = await api.addStaff(merchant);
  });

  afterAll(async () => {
    await api.close();
  });

  const listRoutes = (): string[] => {
    const express = api.app.getHttpAdapter().getInstance() as unknown as ExpressApp;
    return express.router.stack
      .flatMap(({ route }) =>
        route === undefined
          ? []
          : Object.keys(route.methods).map((method) => `${method.toUpperCase()} ${route.path}`),
      )
      .sort();
  };

  const isLetIn = async (caller: Caller, route: string): Promise<boolean> => {
    const [method = '', path = ''] = route.split(' ');
    const send = caller[method.toLowerCase() as keyof Caller];
    const answer = await send(path.replace(':id', SOME_ID), {});
    const { error } = answer.body as { error?: { code: string } };
    return !['unauthorized', 'forbidden', 'no_merchant'].includes(error?.code ?? '');
  };

  /** Signing in for each route, because one of them signs the session out. */
  const findOpenRoutes = async (openCaller: () => Caller | Promise<Caller>): Promise<string[]> => {
    const open: string[] = [];
    for (const route of listRoutes()) {
      if (await isLetIn(await openCaller(), route)) open.push(route);
    }
    return open;
  };

  const openKey = async (scope: string): Promise<Caller> => {
    const key = { name: scope, scopes: [scope], test_mode: true };
    const signature = await merchant.owner.sign('api_key.create', key);
    const created = merchant.owner.post('/v2/api-keys', { ...key, ...signature });
    const { key: token } = await bodyOf<{ key: string }>(created, 201);
    return api.withHeaders({ Authorization: `Bearer ${token}` });
  };

  it.each<[caller: string, routes: readonly string[][], open: () => Caller | Promise<Caller>]>([
    ['anyone', [OPEN_TO_EVERYONE], () => api.anonymous],
    ['a wallet without an account', [OPEN_TO_EVERYONE, FOR_ANY_WALLET], () => api.signIn()],
    [
      'a key that reads',
      [OPEN_TO_EVERYONE.filter((route) => route !== 'POST /v2/payments'), FOR_READING_KEYS],
      () => openKey('payments:read'),
    ],
    [
      'a key that writes',
      [OPEN_TO_EVERYONE.filter((route) => route !== 'GET /v2/payments/:id'), FOR_WRITING_KEYS],
      () => openKey('payments:write'),
    ],
    [
      'staff',
      [OPEN_TO_EVERYONE, FOR_ANY_WALLET, FOR_READING_KEYS, FOR_WRITING_KEYS, FOR_THE_TEAM],
      () => api.signIn(staff.account),
    ],
    [
      'the owner',
      [
        OPEN_TO_EVERYONE,
        FOR_ANY_WALLET,
        FOR_READING_KEYS,
        FOR_WRITING_KEYS,
        FOR_THE_TEAM,
        FOR_THE_OWNER,
      ],
      () => api.signIn(merchant.owner.account),
    ],
  ])('%s gets in on exactly these', async (_caller, routes, openCaller) => {
    expect(await findOpenRoutes(openCaller)).toEqual(routes.flat().sort());
  });

  it('are the ones that the API document says need an account', async () => {
    const { paths } = await buildOpenApiDocument();
    const documented = Object.entries(paths).flatMap(([path, operations]) =>
      Object.entries(operations as Record<string, { responses: object }>)
        .filter(([, { responses }]) => '403' in responses)
        .map(([method]) => `${method.toUpperCase()} ${path.replace('{id}', ':id')}`),
    );

    expect(documented.sort()).toEqual(
      [
        'POST /v2/payments',
        ...FOR_READING_KEYS,
        ...FOR_WRITING_KEYS,
        ...FOR_THE_TEAM,
        ...FOR_THE_OWNER,
      ].sort(),
    );
  });

  it('refuses a bad credential on a public route, instead of taking the caller for a stranger', async () => {
    const caller = api.withHeaders({ Authorization: 'Bearer not-a-token' });

    expect((await caller.get('/v2/registry')).status).toBe(401);
  });
});
