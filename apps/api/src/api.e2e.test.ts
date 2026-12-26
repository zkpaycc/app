import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RegistryProvider } from '@app/chain';
import {
  DestinationEntity,
  EventEntity,
  MerchantActionEntity,
  PaymentEntity,
  TransferEntity,
  WebhookDeliveryEntity,
  WebhookEndpointEntity,
  createAppDataSource,
} from '@app/db';
import { parseApiConfig } from '@app/domain';
import { Ed25519Keypair } from '@mysten/sui/keypairs/ed25519';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants.js';
import { MetadataScanner, ModulesContainer, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import {
  CORE_TERM_TAGS,
  FAMILY_CODES,
  decodeId,
  encodeId,
  type Eip155Reader,
  type Term,
} from '@zkpay/core';
import { schemeConstants as evmSchemeConstants } from '@zkpay/sdk/evm';
import { anchorFromRegistry } from '@zkpay/sdk/mint';
import { parseSolanaAddress } from '@zkpay/sdk/solana';
import { formatSolanaAddress } from '@zkpay/sdk/solana';
import { NETWORKS, type Snapshot } from '@zkpay/registry';
import { Redis } from 'ioredis';
import request from 'supertest';
import { IsNull, Not, Repository, type DataSource, type ObjectLiteral } from 'typeorm';
import { privateKeyToAccount, type PrivateKeyAccount } from 'viem/accounts';
import { createSiweMessage } from 'viem/siwe';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { arrivalAt, recordTransfers } from '../../../test/payments.js';
import { AUTH_ACCESS_META_KEY, type RouteAccessMeta } from './auth/decorators.js';
import { buildSolanaSignInText, type SolanaSignInInput } from './auth/verifiers.js';
import { createApiNestApp } from './index.js';
import { checkOpenApiCompat } from './openapi/compat.js';
import { buildOpenApiDocument } from './openapi/generate.js';
import { WebhooksDocsController } from './openapi/webhooks.controller.js';
import { ApiRuntimeService } from './runtime/api-runtime.service.js';

const DATABASE_URL =
  process.env['DATABASE_URL'] ?? 'postgresql://zkpay:zkpay_dev_password@127.0.0.1:5432/zkpay';
const REDIS_URL = process.env['REDIS_URL'] ?? 'redis://127.0.0.1:6379';
const ORIGIN = 'https://app.zkpay.cc';

const OWNER_A_KEY =
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d' as const;
const STAFF_A_KEY =
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a' as const;
const OWNER_B_KEY =
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6' as const;

const MERCHANT_A_PAYOUT_DEST = '0x1111111111111111111111111111111111111111';
const MERCHANT_A_ALT_DEST = '0x2222222222222222222222222222222222222222';
const REFUSING_DEST = `0x${'be'.repeat(20)}`;
const UNREADABLE_DEST = `0x${'dd'.repeat(20)}`;
const MERCHANT_B_PAYOUT_DEST = '0x3333333333333333333333333333333333333333';

const BASE_MAINNET_USDC_ADDR = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913';
const BASE_SEPOLIA_USDC_ADDR = '0x036cbd53842c5426634e7929541ec2318f3dcf7e';

const EVM_FACTORY_ADDRESS = evmSchemeConstants().factory;
const EVM_FACTORY_BYTES = evmSchemeConstants().factoryBytes;

const OPEN_EVM_NETWORKS = ['eip155:1', 'eip155:56', 'eip155:8453', 'eip155:84532'] as const;
const SOLANA_DEVNET = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
const SUI_TESTNET = 'sui:testnet';
const OPEN_NETWORKS = [...OPEN_EVM_NETWORKS, SOLANA_DEVNET, SUI_TESTNET] as const;

const EMPTY_ACCOUNT_READER = {
  getAccountInfo: () => Promise.resolve(null),
  getObject: () => Promise.resolve(null),
};

interface ErrorBody {
  readonly error: {
    readonly code: string;
    readonly message: string;
    readonly param?: string;
    readonly request_id: string;
    readonly details?: Readonly<Record<string, unknown>>;
  };
}

interface PaymentViewBody {
  readonly id: string;
  readonly checkout_url: string;
  readonly kind: string;
  readonly amount: string | null;
  readonly network: string;
  readonly asset: string;
  readonly destination: string;
  readonly quote_expiry: string | null;
  readonly warnings?: readonly { readonly code: string; readonly message: string }[];
  readonly digest: string;
  readonly sequence: number;
  readonly transfers: readonly unknown[];
  readonly livemode: boolean;
  readonly destination_retired_at?: string | null;
  readonly owner?: {
    readonly reference_id: string | null;
    readonly resolution: string | null;
    readonly refund_tx_hash: string | null;
  };
}

function bodyOf<T>(res: request.Response, assert?: (body: T) => void): T {
  const val = res.body as T;
  assert?.(val);
  return val;
}

function must<T>(value: T | undefined | null, label: string): T {
  if (value === undefined || value === null) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.replace(/^0x/i, '');
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function encodeMinimalUint(value: bigint): Uint8Array {
  if (value <= 0n) {
    throw new RangeError('amount must be positive');
  }
  const hex = value.toString(16);
  const padded = hex.length % 2 === 0 ? hex : `0${hex}`;
  return Uint8Array.from(Buffer.from(padded, 'hex'));
}

function mintTestEvmPaymentId(params: {
  readonly chainIdHex: string;
  readonly destination: string;
  readonly tokenAddress?: string;
  readonly amount?: bigint;
  readonly quoteExpiry?: bigint;
  readonly anchor?: Uint8Array;
  readonly nonceByte: number;
}): string {
  const networkRef = hexToBytes(params.chainIdHex);
  const destination = hexToBytes(params.destination);
  const nonce = new Uint8Array(16).fill(params.nonceByte);
  const terms: Term[] = [];
  if (params.tokenAddress !== undefined) {
    terms.push({ tag: CORE_TERM_TAGS.asset, value: hexToBytes(params.tokenAddress) });
  }
  if (params.amount !== undefined) {
    terms.push({ tag: CORE_TERM_TAGS.amount, value: encodeMinimalUint(params.amount) });
  }
  if (params.quoteExpiry !== undefined) {
    terms.push({ tag: CORE_TERM_TAGS.quoteExpiry, value: encodeMinimalUint(params.quoteExpiry) });
  }
  return encodeId({
    family: FAMILY_CODES.eip155,
    scheme: 1,
    networkRef,
    anchor: params.anchor ?? EVM_FACTORY_BYTES,
    destination,
    nonce,
    terms,
  });
}

function createMockEoaEip155Reader(): Eip155Reader {
  return {
    getBalance: () => Promise.resolve(0n),
    getCode: () => Promise.resolve(new Uint8Array(0)),
    call: ({ stateOverride }) => {
      const probe = Object.values(stateOverride ?? {})[0]?.code ?? new Uint8Array(0);
      const probeHex = Buffer.from(probe).toString('hex');
      if (probeHex.includes(UNREADABLE_DEST.slice(2))) return Promise.reject(new Error('RPC down'));
      return Promise.resolve(Uint8Array.of(probeHex.includes(REFUSING_DEST.slice(2)) ? 0x00 : 0x01));
    },
  };
}

/** The SDK tests the on-chain contract check. Doing it here would need the whole deployed program. */
function trustRegistryAnchor(runtime: ApiRuntimeService, family: string, network: string): void {
  const snapshot = runtime.registry.client.getSnapshot();
  const anchor = anchorFromRegistry(snapshot, family, 1, network);
  const anchorHex = Buffer.from(anchor.anchor).toString('hex');
  runtime.verifiedAnchorCache.set(`${network}\0${family}/1\0${anchorHex}`, anchor);
}

function buildTestRegistrySnapshotFile(dir: string): string {
  const require = createRequire(import.meta.url);
  const basePath = require.resolve('@zkpay/registry/snapshot.json');
  const snap = JSON.parse(readFileSync(basePath, 'utf8')) as {
    assets: Array<Record<string, unknown>>;
    networks: Array<Record<string, unknown>>;
    schemeDeployments: Array<Record<string, unknown>>;
    specRef: Record<string, unknown>;
    webhookSigners: unknown[];
  };

  for (const dep of snap.schemeDeployments) {
    if (OPEN_EVM_NETWORKS.some((network) => network === dep['caip2'])) {
      dep['status'] = 'active';
      dep['anchor'] = EVM_FACTORY_ADDRESS;
      dep['treasury'] = '0x000000000000000000000000000000000000dEaD';
      dep['deployBlock'] = 1;
      dep['deployTx'] = `0x${'11'.repeat(32)}`;
    }
  }
  for (const asset of snap.assets) {
    asset['sweepThreshold'] = '100000';
  }

  const outPath = join(dir, 'test-registry.json');
  const typedSnap = snap as unknown as Snapshot;
  writeFileSync(outPath, JSON.stringify(typedSnap), 'utf8');
  return outPath;
}

async function signInEvm(
  app: NestExpressApplication,
  account: PrivateKeyAccount,
  chainId = 8453,
): Promise<{
  readonly token: string;
  readonly account: string;
  readonly merchant: { id: string; role: string } | null;
}> {
  const nonceRes = await request(app.getHttpServer())
    .get('/v2/auth/nonce?family=eip155')
    .set('Origin', ORIGIN)
    .expect(200);
  const { nonce } = bodyOf<{ nonce: string }>(nonceRes);

  const message = createSiweMessage({
    address: account.address,
    chainId,
    domain: 'app.zkpay.cc',
    nonce,
    uri: ORIGIN,
    version: '1',
    statement: 'Sign in to zkpay.',
    issuedAt: new Date(),
  });
  const signature = await account.signMessage({ message });

  const sessionRes = await request(app.getHttpServer())
    .post('/v2/auth/session')
    .set('Origin', ORIGIN)
    .send({ family: 'eip155', message, signature })
    .expect(200);

  return bodyOf<{
    token: string;
    account: string;
    merchant: { id: string; role: string } | null;
  }>(sessionRes);
}

async function signOwnerAction(
  app: NestExpressApplication,
  token: string,
  account: PrivateKeyAccount,
  action: string,
  params: Record<string, unknown>,
): Promise<{ readonly action_nonce: string; readonly action_signature: string }> {
  const res = await request(app.getHttpServer())
    .post('/v2/auth/actions')
    .set('Authorization', `Bearer ${token}`)
    .set('Origin', ORIGIN)
    .send({ action, params })
    .expect(200);
  const { nonce, text } = bodyOf<{ nonce: string; text: string }>(res);
  const sig = await account.signMessage({ message: text });
  return { action_nonce: nonce, action_signature: sig };
}

describe('apps/api v2 full e2e (Postgres 18.6 + Redis 8.12.2 + NestJS 12)', () => {
  let tempDir: string;
  let dataSource: DataSource;
  let redis: Redis;
  let subscriberRedis: Redis;
  let runtime: ApiRuntimeService;
  let app: NestExpressApplication;
  let initialized = false;

  const ownerA = privateKeyToAccount(OWNER_A_KEY);
  const staffA = privateKeyToAccount(STAFF_A_KEY);
  const ownerB = privateKeyToAccount(OWNER_B_KEY);

  let ownerAToken = '';
  let ownerBToken = '';
  let merchantAId = '';
  let liveKeyA = '';
  let testKeyA = '';
  let liveKeyB = '';
  let baseMainnetPaymentId = '';
  let baseMainnetDigest = '';
  let baseSepoliaPaymentId = '';
  let baseSepoliaDigest = '';
  let firstDestIdA = '';

  beforeAll(async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'zkpay-api-e2e-'));
    const registryPath = buildTestRegistrySnapshotFile(tempDir);

    dataSource = createAppDataSource(DATABASE_URL);
    await dataSource.initialize();
    await dataSource.runMigrations();

    await dataSource.query(`
      TRUNCATE TABLE
        webhook_deliveries, events, webhook_endpoints,
        operator_txs, transfers, payments,
        destinations, api_keys, merchant_wallets, merchant_actions, merchants
      RESTART IDENTITY CASCADE
    `);

    redis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    subscriberRedis = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
    await redis.flushdb();

    const config = parseApiConfig({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      JWT_SECRET: 'e2e-test-jwt-secret-key-minimum-32-characters-long',
      IP_HASH_PEPPER: 'b'.repeat(64),
      ENABLED_NETWORKS: OPEN_NETWORKS.join(','),
      CORS_ORIGINS: ORIGIN,
      PAY_ORIGIN: 'https://pay.zkpay.cc',
      REGISTRY_OVERRIDE_PATH: registryPath,
      REQUIRE_PINNED_DESTINATION: 'true',
    });

    const registry = new RegistryProvider({
      overridePath: registryPath,
      nodeEnv: 'test',
      enabledNetworks: config.enabledNetworks,
    });

    const mockReader = createMockEoaEip155Reader();
    runtime = new ApiRuntimeService({
      config,
      dataSource,
      redis,
      subscriberRedis,
      registry,
      readerOverrides: Object.fromEntries(
        OPEN_NETWORKS.map((network) => [
          network,
          OPEN_EVM_NETWORKS.some((evm) => evm === network) ? mockReader : EMPTY_ACCOUNT_READER,
        ]),
      ),
      allowHttpWebhookLocalhost: true,
    });

    trustRegistryAnchor(runtime, 'solana', SOLANA_DEVNET);
    trustRegistryAnchor(runtime, 'sui', SUI_TESTNET);

    app = await createApiNestApp(runtime);
    await app.listen(0, '127.0.0.1');
    initialized = true;
  });

  afterAll(async () => {
    if (initialized) {
      await runtime.closeQueues();
      await app.close();
      await Promise.allSettled([subscriberRedis.quit(), redis.quit(), dataSource.destroy()]);
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function expectDestinationChangeRecorded(
    res: request.Response,
    signedAction: string,
    change: Record<string, unknown>,
  ): Promise<void> {
    const changeId = bodyOf<{ change_id: string }>(res).change_id;
    const event = await dataSource
      .getRepository(EventEntity)
      .findOneByOrFail({ dedupeKey: `destination.changed:${changeId}` });
    expect(event).toMatchObject({
      type: 'destination.changed',
      merchantId: merchantAId,
      data: { change: { id: changeId, ...change } },
    });
    const auditRow = await dataSource
      .getRepository(MerchantActionEntity)
      .findOneByOrFail({ id: changeId });
    expect(auditRow).toMatchObject({ merchantId: merchantAId, action: signedAction });
    expect(auditRow.signature).toMatch(/^0x[0-9a-f]+$/);
  }

  // -------------------------------------------------------------------------
  // 1. AUTH-03 Route Inventory & OpenApiDocs Isolation
  // -------------------------------------------------------------------------
  it('AUTH-03: every runtime route declares @Public/@Session/@Owner and WebhooksDocsController is unmounted', () => {
    const modulesContainer = app.get(ModulesContainer);
    const reflector = app.get(Reflector);
    const scanner = new MetadataScanner();

    let routeCount = 0;
    const unannotated: string[] = [];
    let foundDocsController = false;

    for (const mod of modulesContainer.values()) {
      for (const wrapper of mod.controllers.values()) {
        const metatype = wrapper.metatype;
        const instance: unknown = wrapper.instance;
        if (metatype === WebhooksDocsController) {
          foundDocsController = true;
        }
        if (instance === null || instance === undefined || typeof instance !== 'object') continue;
        const proto = Object.getPrototypeOf(instance) as Record<string, unknown>;
        const methodNames = scanner.getAllMethodNames(proto);
        for (const name of methodNames) {
          const handler = proto[name];
          if (typeof handler !== 'function') continue;
          const pathMeta: unknown = Reflect.getMetadata(PATH_METADATA, handler);
          const methodMeta: unknown = Reflect.getMetadata(METHOD_METADATA, handler);
          if (pathMeta === undefined || methodMeta === undefined) continue;
          routeCount += 1;
          const access = reflector.getAllAndOverride<RouteAccessMeta | undefined>(
            AUTH_ACCESS_META_KEY,
            [handler, metatype as new (...args: never[]) => unknown],
          );
          if (access === undefined) {
            unannotated.push(`${metatype?.name ?? 'Unknown'}.${name}`);
          }
        }
      }
    }

    expect(foundDocsController).toBe(false);
    expect(routeCount).toBeGreaterThanOrEqual(35);
    expect(unannotated).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 2. API-07 & WH-01 OpenAPI 3.1.0 Drift & Additive Compat Check
  // -------------------------------------------------------------------------
  it('API-07 & WH-01: OpenAPI 3.1.0 matches committed openapi.json byte-for-byte with 10 webhooks and compat checker works', async () => {
    const freshDoc = await buildOpenApiDocument();
    const here = dirname(fileURLToPath(import.meta.url));
    const committedPath = resolve(here, '../openapi.json');
    const committedText = readFileSync(committedPath, 'utf8');
    expect(`${JSON.stringify(freshDoc, null, 2)}\n`).toBe(committedText);

    expect(freshDoc.openapi).toBe('3.1.0');
    const docRecord = freshDoc as unknown as Record<string, unknown>;
    const webhooks = docRecord['webhooks'] as Record<string, unknown>;
    expect(Object.keys(webhooks).sort()).toEqual([
      'destination.changed',
      'payment.confirmed',
      'payment.deferred',
      'payment.forwarded',
      'payment.overpaid',
      'payment.partial',
      'payment.seen',
      'payment.wrong_asset',
      'payment.wrong_network',
      'webhook.ping',
    ]);

    const paths = Object.keys(freshDoc.paths);
    expect(paths.slice(0, 2)).toEqual(['/v2/payments', '/v2/payments/{id}']);
    expect(paths.slice(-2)).toEqual(['/livez', '/readyz']);

    expect(checkOpenApiCompat(docRecord, docRecord)).toEqual([]);

    const broken = structuredClone(docRecord) as {
      paths: Record<string, unknown>;
      webhooks: Record<string, unknown>;
      components: {
        schemas: Record<string, { properties?: Record<string, Record<string, unknown>> }>;
      };
    };
    delete broken.paths['/v2/payments'];
    delete broken.webhooks['payment.forwarded'];
    const errCodeProp = broken.components.schemas['ApiErrorBodyDto']?.properties?.['code'];
    if (errCodeProp !== undefined && Array.isArray(errCodeProp['x-known-values'])) {
      errCodeProp['x-known-values'] = (errCodeProp['x-known-values'] as string[]).slice(1);
    }

    const violations = checkOpenApiCompat(docRecord, broken);
    expect(violations.length).toBeGreaterThanOrEqual(3);
    expect(violations.some((v) => v.path === 'paths./v2/payments')).toBe(true);
    expect(violations.some((v) => v.path === 'webhooks.payment.forwarded')).toBe(true);
    expect(violations.some((v) => v.path.includes('x-known-values'))).toBe(true);
  });

  it('serves the committed OpenAPI document to any origin and mounts no docs page', async () => {
    const committed = readFileSync(
      resolve(dirname(fileURLToPath(import.meta.url)), '../openapi.json'),
      'utf8',
    );
    const res = await request(app.getHttpServer())
      .get('/v2/openapi.json')
      .set('Origin', 'https://docs.zkpay.cc')
      .expect(200)
      .expect('content-type', /^application\/json/)
      .expect('access-control-allow-origin', '*');
    expect(res.text).toBe(committed);

    await request(app.getHttpServer())
      .get('/v2/openapi.json')
      .set('If-None-Match', must(res.headers['etag'], 'etag'))
      .expect(304);

    for (const path of ['/docs', '/api', '/swagger']) {
      await request(app.getHttpServer()).get(path).expect(404);
    }
  });

  // -------------------------------------------------------------------------
  // 3. System Health, Registry, Headers, 16 KiB Body Cap
  // -------------------------------------------------------------------------
  it('serves /livez, /readyz, /v2/registry (SHA-256 verified), helmet headers, and 413 cap', async () => {
    const live = await request(app.getHttpServer()).get('/livez').expect(200);
    const liveBody = bodyOf<{ status: string; role: string; version: string }>(live);
    expect(liveBody.status).toBe('ok');
    expect(liveBody.role).toBe('api');
    expect(liveBody.version.length).toBeGreaterThan(0);
    expect(live.headers['x-request-id']).toMatch(/^req_/);
    expect(live.headers['x-powered-by']).toBeUndefined();
    expect(live.headers['x-content-type-options']).toBe('nosniff');

    const readyRes = await request(app.getHttpServer()).get('/readyz').expect(200);
    const ready = bodyOf<{
      status: string;
      version: string;
      checks: { postgres: { ok: boolean }; redis: { ok: boolean } };
    }>(readyRes);
    expect(ready.status).toBe('ready');
    expect(ready.version.length).toBeGreaterThan(0);
    expect(ready.checks.postgres.ok).toBe(true);
    expect(ready.checks.redis.ok).toBe(true);

    const reg = await request(app.getHttpServer()).get('/v2/registry').expect(200);
    const shaHeader = reg.headers['x-zkpay-registry-sha256'];
    const computedSha = createHash('sha256').update(reg.text, 'utf8').digest('hex');
    expect(shaHeader).toBe(computedSha);

    const oversizedRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .send({ id: 'zkpay1test', padding: 'x'.repeat(17_000) })
      .expect(413);
    const oversized = bodyOf<ErrorBody>(oversizedRes);
    expect(oversized.error.code).toBe('request_too_large');
    expect(oversized.error.request_id).toMatch(/^req_/);
  });

  // -------------------------------------------------------------------------
  // 4. Multi-Family CAIP-122 Auth (EVM SIWE, Solana SIWS, Sui Personal Msg)
  // -------------------------------------------------------------------------
  it.each(['/V2/auth/nonce', '/v2/auth/NONCE', '/v2/auth/nonce/'])(
    'does not serve %s, which the exact-path edge rate limit would miss',
    async (path) => {
      await request(app.getHttpServer()).get('/v2/auth/nonce').set('Origin', ORIGIN).expect(200);
      await request(app.getHttpServer()).get(path).set('Origin', ORIGIN).expect(404);
    },
  );

  it('AUTH-01/02/05: verifies EVM SIWE single-use concurrent GETDEL, logout denylist, Solana SIWS, and Sui sign-in', async () => {
    const nonceRes = await request(app.getHttpServer())
      .get('/v2/auth/nonce?family=eip155')
      .set('Origin', ORIGIN)
      .expect(200);
    const { nonce } = bodyOf<{ nonce: string }>(nonceRes);
    const siweMsg = createSiweMessage({
      address: ownerA.address,
      chainId: 8453,
      domain: 'app.zkpay.cc',
      nonce,
      uri: ORIGIN,
      version: '1',
      statement: 'Sign in to zkpay.',
      issuedAt: new Date(),
    });
    const siweSig = await ownerA.signMessage({ message: siweMsg });

    const [r1, r2] = await Promise.all([
      request(app.getHttpServer())
        .post('/v2/auth/session')
        .set('Origin', ORIGIN)
        .send({ family: 'eip155', message: siweMsg, signature: siweSig }),
      request(app.getHttpServer())
        .post('/v2/auth/session')
        .set('Origin', ORIGIN)
        .send({ family: 'eip155', message: siweMsg, signature: siweSig }),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 401]);
    const okRes = r1.status === 200 ? r1 : r2;
    const tempToken = bodyOf<{ token: string }>(okRes).token;

    // Bad Bearer token on @Public() route must 401 (never silent downgrade)
    await request(app.getHttpServer())
      .get('/v2/registry')
      .set('Authorization', 'Bearer invalid.jwt.token')
      .expect(401);

    // Logout revokes jti immediately in Redis
    await request(app.getHttpServer())
      .delete('/v2/auth/session')
      .set('Authorization', `Bearer ${tempToken}`)
      .set('Origin', ORIGIN)
      .expect(204);
    await request(app.getHttpServer())
      .get('/v2/merchants/me')
      .set('Authorization', `Bearer ${tempToken}`)
      .set('Origin', ORIGIN)
      .expect(401);

    // Solana Ed25519 SIWS sign-in (`AUTH-05`)
    const solPair = generateKeyPairSync('ed25519');
    const spkiDer = solPair.publicKey.export({ type: 'spki', format: 'der' });
    const rawSolPub32 = Uint8Array.from(spkiDer.subarray(spkiDer.length - 32));
    const solAddress = formatSolanaAddress(rawSolPub32);

    const solNonceRes = await request(app.getHttpServer())
      .get(`/v2/auth/nonce?family=solana&address=${encodeURIComponent(solAddress)}`)
      .set('Origin', ORIGIN)
      .expect(200);
    const { nonce: solNonce, input: solInput } = bodyOf<{
      nonce: string;
      input: SolanaSignInInput;
    }>(solNonceRes);
    const solTextBytes = Buffer.from(buildSolanaSignInText(solInput), 'utf8');
    const solSig = cryptoSign(null, solTextBytes, solPair.privateKey);

    const solSessionRes = await request(app.getHttpServer())
      .post('/v2/auth/session')
      .set('Origin', ORIGIN)
      .send({
        family: 'solana',
        nonce: solNonce,
        signed_message: solTextBytes.toString('base64'),
        signature: solSig.toString('base64'),
      })
      .expect(200);
    expect(bodyOf<{ account: string }>(solSessionRes).account).toBe(
      `${NETWORKS.SOLANA_DEVNET}:${solAddress}`,
    );

    // Sui Ed25519 personal-message sign-in (`AUTH-05`)
    const suiKp = Ed25519Keypair.generate();
    const suiAddress = suiKp.getPublicKey().toSuiAddress();
    const suiNonceRes = await request(app.getHttpServer())
      .get(`/v2/auth/nonce?family=sui&address=${encodeURIComponent(suiAddress)}`)
      .set('Origin', ORIGIN)
      .expect(200);
    const { nonce: suiNonce, text: suiText } = bodyOf<{ nonce: string; text: string }>(suiNonceRes);
    const suiSigned = await suiKp.signPersonalMessage(new TextEncoder().encode(suiText));

    const suiSessionRes = await request(app.getHttpServer())
      .post('/v2/auth/session')
      .set('Origin', ORIGIN)
      .send({
        family: 'sui',
        nonce: suiNonce,
        signature: suiSigned.signature,
      })
      .expect(200);
    expect(bodyOf<{ account: string }>(suiSessionRes).account).toBe(
      `${NETWORKS.SUI_TESTNET}:${suiAddress}`,
    );
  });

  // -------------------------------------------------------------------------
  // 5. Merchant Creation, 2-Step Onboarding, Staff Invite & Action Headers
  // -------------------------------------------------------------------------
  it('AUTH-04/06 & D-172/D-175: merchant creation, 2-step onboarding, staff invite/remove, and owner protection', async () => {
    const sessA = await signInEvm(app, ownerA);
    ownerAToken = sessA.token;

    const createA = await request(app.getHttpServer())
      .post('/v2/merchants')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ display_name: 'Acme Store', alert_email: 'ops@acme.test' })
      .expect(201);
    merchantAId = bodyOf<{ id: string }>(createA).id;
    expect(createA.body).not.toHaveProperty('alert_email');

    const profileA = await request(app.getHttpServer())
      .get('/v2/merchants/me')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(profileA.body).toMatchObject({ id: merchantAId, display_name: 'Acme Store' });
    expect(profileA.body).not.toHaveProperty('alert_email');

    // Duplicate merchant creation on same wallet -> 409 wallet_already_linked
    await request(app.getHttpServer())
      .post('/v2/merchants')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ display_name: 'Duplicate' })
      .expect(409);

    // 2-step onboarding: pin initial payout destination + starter test/live keys in ONE signature
    const onboardParams = {
      destinations: [{ family: 'eip155', destination: MERCHANT_A_PAYOUT_DEST }],
      create_starter_keys: true,
    };
    const onboardSig = await signOwnerAction(
      app,
      ownerAToken,
      ownerA,
      'onboarding.setup',
      onboardParams,
    );
    const onboardRes = await request(app.getHttpServer())
      .post('/v2/merchants/me/onboarding')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ ...onboardParams, ...onboardSig })
      .expect(201);

    const onboardBody = bodyOf<{
      destinations: Array<{ id: string; family: string; status: string }>;
      api_keys: Array<{ key: string; test_mode: boolean }>;
    }>(onboardRes);
    expect(onboardBody.destinations).toHaveLength(1);
    firstDestIdA = must(onboardBody.destinations[0], 'first destination').id;
    expect(onboardBody.api_keys).toHaveLength(2);
    testKeyA = must(
      onboardBody.api_keys.find((k) => k.test_mode),
      'starter test key',
    ).key;
    liveKeyA = must(
      onboardBody.api_keys.find((k) => !k.test_mode),
      'starter live key',
    ).key;
    expect(testKeyA).toMatch(/^zk_test_/);
    expect(liveKeyA).toMatch(/^zk_live_/);

    // Owner B & Merchant B
    const sessB = await signInEvm(app, ownerB);
    ownerBToken = sessB.token;
    await request(app.getHttpServer())
      .post('/v2/merchants')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('Origin', ORIGIN)
      .send({ display_name: 'Beta Shop' })
      .expect(201);
    const onboardBParams = {
      destinations: [{ family: 'eip155', destination: MERCHANT_B_PAYOUT_DEST }],
      create_starter_keys: true,
    };
    const onboardBSig = await signOwnerAction(
      app,
      ownerBToken,
      ownerB,
      'onboarding.setup',
      onboardBParams,
    );
    const onboardBRes = await request(app.getHttpServer())
      .post('/v2/merchants/me/onboarding')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('Origin', ORIGIN)
      .send({ ...onboardBParams, ...onboardBSig })
      .expect(201);
    liveKeyB = must(
      bodyOf<{ api_keys: Array<{ key: string; test_mode: boolean }> }>(onboardBRes).api_keys.find(
        (k) => !k.test_mode,
      ),
      'merchant B live key',
    ).key;

    // Staff wallet invite & accept & removal
    const inviteParams = {
      family: 'eip155',
      address: staffA.address.toLowerCase(),
      role: 'staff',
    };
    const inviteSig = await signOwnerAction(
      app,
      ownerAToken,
      ownerA,
      'wallet.link',
      inviteParams,
    );
    const inviteRes = await request(app.getHttpServer())
      .post('/v2/merchants/me/wallets')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ ...inviteParams, ...inviteSig })
      .expect(201);
    const inviteId = bodyOf<{ invite: { id: string } }>(inviteRes).invite.id;

    const staffSess = await signInEvm(app, staffA);
    const readInvite = await request(app.getHttpServer())
      .get(`/v2/wallet-invites/${inviteId}`)
      .set('Authorization', `Bearer ${staffSess.token}`)
      .set('Origin', ORIGIN)
      .expect(200);
    const joinSig = await staffA.signMessage({
      message: bodyOf<{ text: string }>(readInvite).text,
    });
    const acceptRes = await request(app.getHttpServer())
      .post(`/v2/wallet-invites/${inviteId}/accept`)
      .set('Authorization', `Bearer ${staffSess.token}`)
      .set('Origin', ORIGIN)
      .send({ signature: joinSig })
      .expect(201);
    const staffWalletId = bodyOf<{ id: string }>(acceptRes).id;

    // Staff can read profile, CANNOT call owner-only api-keys creation
    await request(app.getHttpServer())
      .get('/v2/merchants/me')
      .set('Authorization', `Bearer ${staffSess.token}`)
      .set('Origin', ORIGIN)
      .expect(200);
    await request(app.getHttpServer())
      .post('/v2/api-keys')
      .set('Authorization', `Bearer ${staffSess.token}`)
      .set('Origin', ORIGIN)
      .send({ name: 'nope', scopes: ['payments:read'], test_mode: true })
      .expect(403);

    // Owner cannot remove owner wallet (`409 owner_not_removable`)
    const walletsRes = await request(app.getHttpServer())
      .get('/v2/merchants/me/wallets')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    const ownerWalletRow = must(
      bodyOf<{ data: Array<{ id: string; role: string }> }>(walletsRes).data.find(
        (w) => w.role === 'owner',
      ),
      'owner wallet row',
    );
    await request(app.getHttpServer())
      .delete(`/v2/merchants/me/wallets/${ownerWalletRow.id}`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(409);

    // Owner removes staff wallet via X-Zkpay-Action-* headers on DELETE
    const removeSig = await signOwnerAction(app, ownerAToken, ownerA, 'wallet.remove', {
      wallet_id: staffWalletId,
    });
    await request(app.getHttpServer())
      .delete(`/v2/merchants/me/wallets/${staffWalletId}`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .set('X-Zkpay-Action-Nonce', removeSig.action_nonce)
      .set('X-Zkpay-Action-Signature', removeSig.action_signature)
      .expect(204);
  });

  it('has no merchant profile update route and no alert email action to sign', async () => {
    await request(app.getHttpServer())
      .patch('/v2/merchants/me')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ alert_email: 'ops@acme.test' })
      .expect(404);

    const challengeRes = await request(app.getHttpServer())
      .post('/v2/auth/actions')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ action: 'merchant.alert_email', params: { alert_email: 'ops@acme.test' } })
      .expect(400);
    expect(bodyOf<ErrorBody>(challengeRes).error).toMatchObject({
      code: 'invalid_request',
      param: 'action',
    });
  });

  // -------------------------------------------------------------------------
  // 6. Payments, D-175 Key Mode Isolation, IDOR, D-173 No Claim, Idempotency
  // -------------------------------------------------------------------------
  it('API-05/06 & D-173/D-175: payment registration, key_mode_mismatch, no claim rule, IDOR, idempotency, resolution, forwards, exports', async () => {
    baseMainnetPaymentId = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_PAYOUT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 25_000_000n,
      nonceByte: 0x11,
    });

    baseSepoliaPaymentId = mintTestEvmPaymentId({
      chainIdHex: '0x014a34',
      destination: MERCHANT_A_PAYOUT_DEST,
      tokenAddress: BASE_SEPOLIA_USDC_ADDR,
      amount: 10_000_000n,
      nonceByte: 0x22,
    });

    // D-175: zk_test_ key MUST be rejected on mainnet (403 key_mode_mismatch)
    const wrongModeTest = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${testKeyA}`)
      .send({ id: baseMainnetPaymentId })
      .expect(403);
    expect(bodyOf<ErrorBody>(wrongModeTest).error.details?.['reason']).toBe('key_mode_mismatch');

    // D-175: zk_live_ key MUST be rejected on testnet (403 key_mode_mismatch)
    const wrongModeLive = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: baseSepoliaPaymentId })
      .expect(403);
    expect(bodyOf<ErrorBody>(wrongModeLive).error.details?.['reason']).toBe('key_mode_mismatch');

    // Authenticated caller passing inline webhook_url -> 422 webhook_url_requires_endpoint
    const inlineWhErr = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: baseMainnetPaymentId, webhook_url: 'http://127.0.0.1:9999/hook' })
      .expect(422);
    expect(bodyOf<ErrorBody>(inlineWhErr).error.code).toBe('webhook_url_requires_endpoint');

    // Deposit address mismatch -> 409 deposit_mismatch
    const mismatchErr = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({
        id: baseMainnetPaymentId,
        deposit_address: '0x000000000000000000000000000000000000dead',
      })
      .expect(409);
    expect(bodyOf<ErrorBody>(mismatchErr).error.code).toBe('deposit_mismatch');

    // Valid Base Mainnet registration with Idempotency-Key -> 201
    const regLiveRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .set('Idempotency-Key', 'idem-live-001')
      .send({
        id: baseMainnetPaymentId,
        reference_id: 'INV-1001',
        metadata: { plan: 'pro' },
      })
      .expect(201);
    const regLive = bodyOf<PaymentViewBody>(regLiveRes);
    baseMainnetDigest = regLive.digest;
    expect(regLive.livemode).toBe(true);
    expect(regLive.owner?.reference_id).toBe('INV-1001');

    // Idempotency replay returns identical response + Idempotent-Replayed: true
    const replayLiveRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .set('Idempotency-Key', 'idem-live-001')
      .send({
        id: baseMainnetPaymentId,
        reference_id: 'INV-1001',
        metadata: { plan: 'pro' },
      })
      .expect(201);
    expect(replayLiveRes.headers['idempotent-replayed']).toBe('true');
    expect(bodyOf<PaymentViewBody>(replayLiveRes).digest).toBe(baseMainnetDigest);

    // Idempotency conflict with different body -> 409 idempotency_conflict
    const idemConflictRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .set('Idempotency-Key', 'idem-live-001')
      .send({ id: baseMainnetPaymentId, reference_id: 'OTHER' })
      .expect(409);
    expect(bodyOf<ErrorBody>(idemConflictRes).error.code).toBe('idempotency_conflict');

    // Valid Base Sepolia registration with zk_test_ -> 201
    const regTestRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${testKeyA}`)
      .send({ id: baseSepoliaPaymentId, reference_id: 'TEST-1' })
      .expect(201);
    const regTest = bodyOf<PaymentViewBody>(regTestRes);
    baseSepoliaDigest = regTest.digest;
    expect(regTest.livemode).toBe(false);

    // Re-register by same merchant -> 200 idempotent
    await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: baseMainnetPaymentId })
      .expect(200);

    // D-173: Anonymous payment CANNOT be claimed by an authenticated merchant (409)
    const anonId = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_PAYOUT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 5_000_000n,
      nonceByte: 0x33,
    });
    await request(app.getHttpServer()).post('/v2/payments').send({ id: anonId }).expect(201);
    const claimAttemptRes = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: anonId })
      .expect(409);
    expect(bodyOf<ErrorBody>(claimAttemptRes).error.code).toBe('payment_already_registered');

    const anonViewRes = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .expect(200);
    expect(bodyOf<PaymentViewBody>(anonViewRes).owner).toBeUndefined();

    const bareDigestRes = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetDigest}`)
      .expect(400);
    expect(bodyOf<ErrorBody>(bareDigestRes).error.code).toBe('invalid_key');

    const merchantBViewRes = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .set('Authorization', `Bearer ${liveKeyB}`)
      .expect(200);
    expect(bodyOf<PaymentViewBody>(merchantBViewRes).owner).toBeUndefined();

    const testKeyReadLiveRes = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .set('Authorization', `Bearer ${testKeyA}`)
      .expect(200);
    expect(bodyOf<PaymentViewBody>(testKeyReadLiveRes).owner).toBeUndefined();

    const liveListARes = await request(app.getHttpServer())
      .get('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(
      bodyOf<{ data: Array<{ digest: string }> }>(liveListARes).data.map((p) => p.digest),
    ).toEqual([baseMainnetDigest]);

    const testListARes = await request(app.getHttpServer())
      .get('/v2/payments')
      .set('Authorization', `Bearer ${testKeyA}`)
      .expect(200);
    expect(
      bodyOf<{ data: Array<{ digest: string }> }>(testListARes).data.map((p) => p.digest),
    ).toEqual([baseSepoliaDigest]);

    const liveListBRes = await request(app.getHttpServer())
      .get('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyB}`)
      .expect(200);
    expect(bodyOf<{ data: unknown[] }>(liveListBRes).data).toEqual([]);

    const refundHash = `0x${'ab'.repeat(32)}`;
    const resolvedRes = await request(app.getHttpServer())
      .post(`/v2/payments/${baseMainnetPaymentId}/resolution`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ resolution: 'refunded', refund_tx_hash: refundHash })
      .expect(200);
    const resolved = bodyOf<PaymentViewBody>(resolvedRes);
    expect(resolved.owner?.resolution).toBe('refunded');
    expect(resolved.owner?.refund_tx_hash).toBe(refundHash);

    await request(app.getHttpServer())
      .post(`/v2/payments/${baseMainnetPaymentId}/resolution`)
      .set('Authorization', `Bearer ${liveKeyB}`)
      .send({ resolution: 'ignored' })
      .expect(404);
    const resolvedPayments = await dataSource
      .getRepository(PaymentEntity)
      .findBy({ resolution: Not(IsNull()) });
    expect(resolvedPayments.map(({ digest }) => digest.toString('hex'))).toEqual([baseMainnetDigest]);

    // Forwards ledger (`D-172`) JSON + CSV + owner isolation over unified `transfers (direction='sweep')`
    await dataSource.getRepository(TransferEntity).save({
      network: 'eip155:8453',
      txHash: `0x${'cc'.repeat(32)}`,
      direction: 'sweep',
      source: 'log:0',
      digest: Buffer.from(baseMainnetDigest, 'hex'),
      depositBytes: Buffer.alloc(20, 0xaa),
      fromAddress: '0x9999999999999999999999999999999999999999',
      asset: `eip155:8453/erc20:${BASE_MAINNET_USDC_ADDR}`,
      amount: '24750000',
      feeAmount: '250000',
      feeTo: 'treasury',
      method: 'sweep',
      status: 'confirmed',
      match: 'swept',
      blockNumber: '123456',
      blockHash: `0x${'cc'.repeat(32)}`,
      blockTime: new Date('2026-12-20T12:00:00Z'),
      confirmedAt: new Date('2026-12-20T12:00:00Z'),
    });

    const forwardsJsonARes = await request(app.getHttpServer())
      .get('/v2/forwards')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    const forwardsJsonA = bodyOf<{
      data: Array<{ net_amount: string; payments: Array<{ id: string }> }>;
    }>(forwardsJsonARes);
    expect(forwardsJsonA.data).toHaveLength(1);
    expect(forwardsJsonA.data[0]?.net_amount).toBe('24750000');
    expect(forwardsJsonA.data[0]?.payments[0]?.id).toBe(baseMainnetPaymentId);

    const forwardsCsvA = await request(app.getHttpServer())
      .get('/v2/forwards?format=csv')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(forwardsCsvA.headers['content-type']).toContain('text/csv');
    expect(forwardsCsvA.text).toContain('24750000');
    expect(forwardsCsvA.text).toContain(baseMainnetPaymentId);

    const forwardsBRes = await request(app.getHttpServer())
      .get('/v2/forwards')
      .set('Authorization', `Bearer ${liveKeyB}`)
      .expect(200);
    expect(bodyOf<{ data: unknown[] }>(forwardsBRes).data).toEqual([]);

    const exportCsv = await request(app.getHttpServer())
      .get('/v2/exports?format=csv')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(exportCsv.text).toContain(baseMainnetPaymentId);
    expect(exportCsv.text).toContain(refundHash);
    expect(exportCsv.text).not.toContain(baseSepoliaDigest);

    const retireSig = await signOwnerAction(app, ownerAToken, ownerA, 'destination.retire', {
      destination_id: firstDestIdA,
    });
    const retireRes = await request(app.getHttpServer())
      .post(`/v2/destinations/${firstDestIdA}/retire`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send(retireSig)
      .expect(200);
    await expectDestinationChangeRecorded(retireRes, 'destination.retire', {
      action: 'retire',
      new: null,
    });

    const retiredViewRes = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .expect(200);
    expect(typeof bodyOf<PaymentViewBody>(retiredViewRes).destination_retired_at).toBe('string');

    // Add replacement destination immediately (`D-171`)
    const addDestParams = {
      family: 'eip155',
      destination: MERCHANT_A_ALT_DEST,
      replaces: null,
    };
    const addDestSig = await signOwnerAction(
      app,
      ownerAToken,
      ownerA,
      'destination.set',
      addDestParams,
    );
    const addDestRes = await request(app.getHttpServer())
      .post('/v2/destinations')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ ...addDestParams, ...addDestSig })
      .expect(201);
    await expectDestinationChangeRecorded(addDestRes, 'destination.set', {
      action: 'add',
      old: null,
      new: bodyOf<{ destination: string }>(addDestRes).destination,
    });

    const changesRes = await request(app.getHttpServer())
      .get('/v2/destinations/changes')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(bodyOf<{ data: unknown[] }>(changesRes).data.length).toBeGreaterThanOrEqual(3);
  });

  it('does not warn the payers of a wallet that another one replaced', async () => {
    const id = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_B_PAYOUT_DEST,
      nonceByte: 0x45,
    });
    await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyB}`)
      .send({ id })
      .expect(201);
    const change = {
      family: 'eip155',
      destination: '0x4444444444444444444444444444444444444444',
      replaces: `eip155:1:${MERCHANT_B_PAYOUT_DEST}`,
    };
    const signature = await signOwnerAction(app, ownerBToken, ownerB, 'destination.set', change);

    await request(app.getHttpServer())
      .post('/v2/destinations')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('Origin', ORIGIN)
      .send({ ...change, ...signature })
      .expect(201);

    const replaced = await request(app.getHttpServer())
      .get('/v2/destinations?status=replaced')
      .set('Authorization', `Bearer ${ownerBToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(bodyOf<{ data: unknown[] }>(replaced).data).toMatchObject([
      { destination: change.replaces, status: 'replaced' },
    ]);
    const shown = await request(app.getHttpServer()).get(`/v2/payments/${id}`).expect(200);
    expect(bodyOf<PaymentViewBody>(shown).destination_retired_at).toBeNull();
  });

  it('answers a public read in full only when something changed', async () => {
    const read = (etag = ''): request.Test =>
      request(app.getHttpServer())
        .get(`/v2/payments/${baseMainnetPaymentId}`)
        .set('If-None-Match', etag);
    const first = await read().expect(200).expect('cache-control', 'no-cache');
    const etag = must(first.headers['etag'], 'etag');
    expect(bodyOf<PaymentViewBody>(first).digest).toBe(baseMainnetDigest);
    await read(etag).expect(304);

    const digest = Buffer.from(baseMainnetDigest, 'hex');
    const payment = await dataSource.getRepository(PaymentEntity).findOneByOrFail({ digest });
    await recordTransfers(dataSource, payment, arrivalAt(payment, { amount: '1' }));

    const changed = bodyOf<PaymentViewBody>(await read(etag).expect(200));
    expect(changed.sequence).toBe(payment.stateVersion + 1);
    expect(changed.transfers).toHaveLength(1);
  });

  it('shows its owner more, and keeps that out of every cache', async () => {
    const res = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200)
      .expect('cache-control', 'private, no-store');

    expect(bodyOf<PaymentViewBody>(res).owner).toMatchObject({ resolution: 'refunded' });
  });

  describe('pinning a destination that cannot take the native coin', () => {
    const refused = { family: 'eip155', destination: REFUSING_DEST };

    it.each([
      ['destination.set', { ...refused, replaces: null }],
      ['onboarding.setup', { destinations: [refused], create_starter_keys: false }],
      [
        'onboarding.setup',
        { destinations: [{ family: 'eip155', destination: `eip155:8453:${REFUSING_DEST}` }] },
      ],
    ])('refuses to issue a %s challenge', async (action, params) => {
      const res = await request(app.getHttpServer())
        .post('/v2/auth/actions')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({ action, params })
        .expect(422);
      expect(bodyOf<ErrorBody>(res).error).toMatchObject({
        code: 'destination_rejects_native',
        param: 'destination',
      });
    });

    it('checks a destination on the networks it runs, whatever network the input names', async () => {
      const destination = `eip155:11155111:${REFUSING_DEST}`;
      const res = await request(app.getHttpServer())
        .post('/v2/auth/actions')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({ action: 'destination.set', params: { family: 'eip155', destination, replaces: null } })
        .expect(422);
      expect(bodyOf<ErrorBody>(res).error.code).toBe('destination_rejects_native');
    });

    it('refuses a destination for a chain this server cannot read', async () => {
      const noReader = vi.spyOn(runtime, 'getReader').mockReturnValue(undefined);
      try {
        const res = await request(app.getHttpServer())
          .post('/v2/auth/actions')
          .set('Authorization', `Bearer ${ownerAToken}`)
          .set('Origin', ORIGIN)
          .send({
            action: 'destination.set',
            params: { family: 'eip155', destination: MERCHANT_A_ALT_DEST, replaces: null },
          })
          .expect(422);
        expect(bodyOf<ErrorBody>(res).error.code).toBe('network_not_active');
      } finally {
        noReader.mockRestore();
      }
    });

    it('reads no chain for a setup with more destinations than there are families', async () => {
      const getReader = vi.spyOn(runtime, 'getReader');
      const destinations = Array.from({ length: 11 }, () => refused);
      const res = await request(app.getHttpServer())
        .post('/v2/auth/actions')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({ action: 'onboarding.setup', params: { destinations } })
        .expect(400);
      expect(bodyOf<ErrorBody>(res).error.code).toBe('invalid_request');
      expect(getReader).not.toHaveBeenCalled();
      getReader.mockRestore();
    });

    it('asks the owner to retry when the chain cannot be read', async () => {
      const res = await request(app.getHttpServer())
        .post('/v2/auth/actions')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({
          action: 'destination.set',
          params: { family: 'eip155', destination: UNREADABLE_DEST, replaces: null },
        })
        .expect(503);
      expect(bodyOf<ErrorBody>(res).error.code).toBe('service_unavailable');
    });
  });

  it.each([
    ['an ERC-20 token', { chainIdHex: '0x2105', tokenAddress: BASE_MAINNET_USDC_ADDR, nonceByte: 0x91 }],
    ['ETH on Base', { chainIdHex: '0x2105', nonceByte: 0x92 }],
    ['ETH on Ethereum', { chainIdHex: '0x01', nonceByte: 0x93 }],
  ])('accepts a payment with no amount in %s', async (_asset, terms) => {
    const id = mintTestEvmPaymentId({ destination: MERCHANT_A_PAYOUT_DEST, ...terms });
    const res = await request(app.getHttpServer()).post('/v2/payments').send({ id }).expect(201);
    expect(bodyOf<PaymentViewBody>(res)).toMatchObject({ kind: 'reusable', amount: null, warnings: [] });
  });

  describe('warnings on a new payment', () => {
    const create = async (
      amount: bigint,
      nonceByte: number,
      body: Record<string, unknown> = {},
      apiKey?: string,
    ): Promise<string[]> => {
      const id = mintTestEvmPaymentId({
        chainIdHex: '0x2105',
        destination: MERCHANT_A_ALT_DEST,
        tokenAddress: BASE_MAINNET_USDC_ADDR,
        amount,
        nonceByte,
      });
      const req = request(app.getHttpServer()).post('/v2/payments');
      if (apiKey !== undefined) void req.set('Authorization', `Bearer ${apiKey}`);
      const res = await req.send({ id, ...body }).expect(201);
      return (bodyOf<PaymentViewBody>(res).warnings ?? []).map(({ code }) => code);
    };

    it('says when the amount is too small to be forwarded', async () => {
      expect(await create(99_999n, 0x94)).toEqual(['below_sweep_threshold']);
      expect(await create(100_000n, 0x95)).toEqual([]);
    });

    it('says when reference_id is dropped because there is no account', async () => {
      const body = { reference_id: 'ORD-1' };
      expect(await create(100_000n, 0x96, body)).toEqual(['reference_id_not_stored']);
      expect(await create(100_000n, 0x97, body, liveKeyA)).toEqual([]);
    });
  });

  it.each([
    ['post', '/v2/orders'],
    ['get', '/v2/orders'],
    ['get', '/v2/orders/abc'],
    ['get', '/v2/quotes'],
    ['get', '/v2/minimums'],
    ['get', '/v2/risk/destination'],
    ['post', '/v2/payments/abc/recover'],
    ['post', '/v2/webhook-endpoints/abc/enable'],
  ] as const)('has no %s %s', async (method, path) => {
    const http = request(app.getHttpServer());
    await http[method](path).set('Authorization', `Bearer ${liveKeyA}`).expect(404);
  });

  it('keeps the tolerance as the only merchant setting', async () => {
    const settings = (req: request.Test): request.Test =>
      req.set('Authorization', `Bearer ${ownerAToken}`).set('Origin', ORIGIN).expect(200);
    const http = request(app.getHttpServer());

    const patched = await settings(
      http.patch('/v2/merchant/settings').send({ tolerance_bps: 50, fiat_currency: 'EUR' }),
    );
    expect(patched.body).toEqual({ tolerance_bps: 50 });
    expect((await settings(http.get('/v2/merchant/settings'))).body).toEqual({ tolerance_bps: 50 });

    await settings(http.patch('/v2/merchant/settings').send({ tolerance_bps: 0 }));
  });

  it('gives the checkout link on create, read, list and export', async () => {
    const id = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_ALT_DEST,
      nonceByte: 0x98,
    });
    const checkoutUrl = `https://pay.zkpay.cc/p/${id}`;
    const asMerchant = (req: request.Test): request.Test =>
      req.set('Authorization', `Bearer ${liveKeyA}`);
    const http = request(app.getHttpServer());

    for (const status of [201, 200]) {
      const created = await asMerchant(http.post('/v2/payments')).send({ id }).expect(status);
      expect(bodyOf<PaymentViewBody>(created).checkout_url).toBe(checkoutUrl);
    }

    const path = `/v2/payments/${id}`;
    const owned = await asMerchant(http.get(path)).expect(200);
    expect(bodyOf<PaymentViewBody>(owned).checkout_url).toBe(checkoutUrl);
    for (const source of ['database', 'cache']) {
      const anonymous = await http.get(path).expect(200);
      expect(bodyOf<PaymentViewBody>(anonymous).checkout_url, source).toBe(checkoutUrl);
    }

    for (const list of ['/v2/payments', '/v2/exports?format=json']) {
      const { data } = bodyOf<{ data: PaymentViewBody[] }>(await asMerchant(http.get(list)).expect(200));
      expect(data.find((payment) => payment.id === id)?.checkout_url, list).toBe(checkoutUrl);
    }
  });

  describe('creating a payment in one call', () => {
    const SOLANA_WALLET = 'GthHv5Dkk15SvJVU1uPhChJDwSEQKpqkqzkgNouJQC2m';
    const SUI_WALLET = `0x${'5c'.repeat(32)}`;
    const base = { network: 'base-sepolia', asset: 'USDC', amount: '25000000' };
    const withWallet = { ...base, destination: MERCHANT_A_ALT_DEST };

    type Caller = 'no key' | 'test key' | 'live key' | 'dashboard';
    const callers: readonly Caller[] = ['no key', 'test key', 'dashboard'];

    const create = (body: object, caller: Caller = 'no key'): request.Test => {
      const req = request(app.getHttpServer()).post('/v2/payments').send(body);
      if (caller === 'test key') return req.set('Authorization', `Bearer ${testKeyA}`);
      if (caller === 'live key') return req.set('Authorization', `Bearer ${liveKeyA}`);
      if (caller === 'dashboard') {
        return req.set('Authorization', `Bearer ${ownerAToken}`).set('Origin', ORIGIN);
      }
      return req;
    };

    const expectRefused = async (
      req: request.Test,
      status: number,
      code: string,
      param: string,
    ): Promise<void> => {
      const { error } = bodyOf<ErrorBody>(await req.expect(status));
      expect(error).toMatchObject({ code, param });
    };

    it.each(callers)('puts the wallet, asset and exact amount in the id: %s', async (caller) => {
      const res = await create(withWallet, caller).expect(201);
      const payment = bodyOf<PaymentViewBody>(res);
      const { fields, terms } = decodeId(payment.id);
      expect(Buffer.from(fields.destination)).toEqual(Buffer.from(hexToBytes(MERCHANT_A_ALT_DEST)));
      expect(terms.asset).toEqual(hexToBytes(BASE_SEPOLIA_USDC_ADDR));
      expect(terms.amount).toBe(25_000_000n);
      expect(payment).toMatchObject({
        network: 'eip155:84532',
        destination: `eip155:84532:${MERCHANT_A_ALT_DEST}`,
        kind: 'single',
        amount: '25000000',
        livemode: false,
        checkout_url: `https://pay.zkpay.cc/p/${payment.id}`,
        warnings: [],
      });
    });

    it.each(['test key', 'dashboard'] as const)('pays the signed wallet by default: %s', async (caller) => {
      const res = await create({ ...base, reference_id: 'ORD-4411' }, caller).expect(201);
      expect(bodyOf<PaymentViewBody>(res)).toMatchObject({
        destination: `eip155:84532:${MERCHANT_A_ALT_DEST}`,
        owner: { reference_id: 'ORD-4411' },
        warnings: [],
      });
    });

    it('takes the example body of the API reference', async () => {
      const { paths } = await buildOpenApiDocument();
      const { content } = paths['/v2/payments']?.post?.requestBody as {
        content: { 'application/json': { examples: Record<string, { value: object }> } };
      };
      const examples = Object.values(content['application/json'].examples);

      expect(examples).toHaveLength(1);
      await create(examples[0]?.value ?? {}).expect(201);
    });

    it('takes the ids that payments return', async () => {
      const first = bodyOf<PaymentViewBody>(await create(withWallet).expect(201));
      const { network, asset, amount, destination } = first;
      const again = await create({ network, asset, amount, destination }).expect(201);
      expect(bodyOf<PaymentViewBody>(again)).toMatchObject({ network, asset, amount, destination });
      expect(bodyOf<PaymentViewBody>(again).id).not.toBe(first.id);
    });

    it.each([
      ['Base', { network: 'base', amount: '25000000' }],
      ['BNB Chain', { network: 'bnb', amount: '25000000000000000000' }],
    ])('keeps 25 USDC exact on %s', async (_name, terms) => {
      const body = { ...terms, asset: 'USDC', destination: MERCHANT_A_ALT_DEST };
      const payment = bodyOf<PaymentViewBody>(await create(body).expect(201));
      expect(payment.amount).toBe(terms.amount);
      expect(decodeId(payment.id).terms.amount).toBe(BigInt(terms.amount));
    });

    it.each([
      ['Solana', { network: 'solana-devnet', asset: 'USDC', destination: SOLANA_WALLET }],
      ['Sui', { network: 'sui-testnet', asset: 'USDC', destination: SUI_WALLET }],
      ['Solana, SOL', { network: 'solana-devnet', asset: 'SOL', destination: SOLANA_WALLET }],
      ['Sui, SUI', { network: 'sui-testnet', asset: 'SUI', destination: SUI_WALLET }],
    ])('creates a payment on %s', async (_name, terms) => {
      const res = await create({ ...terms, amount: '25000000' }).expect(201);
      const payment = bodyOf<PaymentViewBody>(res);
      expect(payment.destination.endsWith(`:${terms.destination}`)).toBe(true);
      expect(decodeId(payment.id).terms.amount).toBe(25_000_000n);
    });

    it.each([
      ['USDC', 'base-sepolia'],
      ['ETH', 'base-sepolia'],
      ['BNB', 'bnb'],
    ])('takes any amount of %s when amount is left out', async (asset, network) => {
      const body = { network, asset, destination: MERCHANT_A_ALT_DEST };
      const res = await create(body).expect(201);
      expect(bodyOf<PaymentViewBody>(res)).toMatchObject({ kind: 'reusable', amount: null });
    });

    it('keeps quote_expiry as it was sent', async () => {
      const quoteExpiry = '2099-01-31T12:00:00Z';
      const res = await create({ ...withWallet, quote_expiry: quoteExpiry }).expect(201);
      expect(bodyOf<PaymentViewBody>(res).quote_expiry).toBe(quoteExpiry);
    });

    it.each([
      '25.00', 25_000_000, '0', '-1', '1e6', '', ' 25', '025', '0x19', (2n ** 256n).toString(),
    ])('refuses the amount %j for every caller', async (amount) => {
      for (const caller of callers) {
        await expectRefused(create({ ...withWallet, amount }, caller), 400, 'invalid_request', 'amount');
      }
    });

    it.each([
      ['no network', { network: undefined }, 400, 'invalid_request', 'network'],
      ['a network zkpay does not know', { network: 'dogechain' }, 400, 'invalid_request', 'network'],
      ['a network this server does not run', { network: 'sepolia' }, 422, 'network_not_active', 'network'],
      ['no asset', { asset: undefined }, 400, 'invalid_request', 'asset'],
      ['an unknown asset', { asset: 'DOGE' }, 422, 'asset_not_supported', 'asset'],
      ['an unlisted token', { asset: `eip155:84532/erc20:0x${'ab'.repeat(20)}` }, 422, 'asset_not_supported', 'asset'],
      ['the native coin of another chain', { asset: 'eip155:84532/slip44:501' }, 422, 'asset_not_supported', 'asset'],
      ['a listed asset of another network', { asset: 'eip155:8453/slip44:60' }, 422, 'asset_not_supported', 'asset'],
      ['a token under the wrong standard', { asset: `eip155:84532/erc721:${BASE_SEPOLIA_USDC_ADDR}` }, 422, 'asset_not_supported', 'asset'],
      ['a malformed Sui coin', { network: 'sui-testnet', asset: 'sui:testnet/coin:abc', destination: SUI_WALLET }, 422, 'asset_not_supported', 'asset'],
      ['a broken wallet', { destination: '0x1234' }, 422, 'destination_invalid', 'destination'],
      ['a wallet on another network', { destination: `eip155:1:${MERCHANT_A_ALT_DEST}` }, 422, 'destination_invalid', 'destination'],
      ['a wallet that refuses ETH', { destination: REFUSING_DEST }, 422, 'destination_rejects_native', 'destination'],
      ['a time without a zone', { quote_expiry: '2099-01-31T12:00:00' }, 400, 'invalid_request', 'quote_expiry'],
      ['a day that does not exist', { quote_expiry: '2099-02-30T12:00:00Z' }, 400, 'invalid_request', 'quote_expiry'],
      ['a time in the past', { quote_expiry: '2020-01-31T12:00:00Z' }, 422, 'quote_expired', 'quote_expiry'],
    ] as const)('refuses %s', async (_name, change, status, code, param) => {
      await expectRefused(create({ ...withWallet, ...change }), status, code, param);
    });

    it.each(['network', 'asset', 'amount', 'destination', 'quote_expiry'])(
      'refuses id together with %s',
      async (field) => {
        const body = { id: baseSepoliaPaymentId, [field]: 'x' };
        await expectRefused(create(body), 400, 'invalid_request', field);
      },
    );

    it('needs a destination when there is no key', async () => {
      await expectRefused(create(base), 400, 'invalid_request', 'destination');
    });

    it.each(['test key', 'dashboard'] as const)('refuses a wallet the owner did not sign for: %s', async (caller) => {
      const count = (): Promise<number> => dataSource.getRepository(PaymentEntity).count();
      const before = await count();
      const body = { ...base, destination: MERCHANT_B_PAYOUT_DEST };
      await expectRefused(create(body, caller), 422, 'destination_not_pinned', 'destination');
      const retired = { ...base, destination: MERCHANT_A_PAYOUT_DEST };
      await expectRefused(create(retired, caller), 422, 'destination_not_pinned', 'destination');
      expect(await count()).toBe(before);
    });

    it('refuses an unsigned wallet even where registering an id does not check it', async () => {
      const config = runtime.config as { REQUIRE_PINNED_DESTINATION: boolean };
      config.REQUIRE_PINNED_DESTINATION = false;
      try {
        const body = { ...base, destination: MERCHANT_B_PAYOUT_DEST };
        await expectRefused(create(body, 'test key'), 422, 'destination_not_pinned', 'destination');
      } finally {
        config.REQUIRE_PINNED_DESTINATION = true;
      }
    });

    it('says to add a wallet when the account has none on that network', async () => {
      const res = await create({ network: 'solana-devnet', asset: 'USDC' }, 'test key').expect(422);
      const { error } = bodyOf<ErrorBody>(res);
      expect(error).toMatchObject({ code: 'destination_not_pinned', param: 'destination' });
      expect(error.message).toContain('Add one in the dashboard');
    });

    it('takes the same Idempotency-Key again once the wallet is added', async () => {
      const body = { network: 'solana-devnet', asset: 'USDC' };
      const send = (): request.Test =>
        create(body, 'test key').set('Idempotency-Key', 'after-adding-a-wallet');
      await send().expect(422);

      const destinations = dataSource.getRepository(DestinationEntity);
      const added = await destinations.save({
        merchantId: merchantAId,
        family: 'solana',
        destination: Buffer.from(parseSolanaAddress(SOLANA_WALLET)),
        caip10: `${SOLANA_DEVNET}:${SOLANA_WALLET}`,
        status: 'active',
        ownerSignature: '0x',
      });
      try {
        const res = await send().expect(201);
        expect(bodyOf<PaymentViewBody>(res).destination).toBe(`${SOLANA_DEVNET}:${SOLANA_WALLET}`);
      } finally {
        await destinations.remove(added);
      }
    });

    it('refuses a signed-in wallet that has no merchant account yet', async () => {
      const { token, merchant } = await signInEvm(app, privateKeyToAccount(`0x${'77'.repeat(32)}`));
      expect(merchant).toBeNull();
      const res = await create(withWallet)
        .set('Authorization', `Bearer ${token}`)
        .set('Origin', ORIGIN)
        .expect(403);
      expect(bodyOf<ErrorBody>(res).error.code).toBe('no_merchant');
    });

    it('asks which wallet when the account has several', async () => {
      const destinations = dataSource.getRepository(DestinationEntity);
      const second = await destinations.save({
        merchantId: merchantAId,
        family: 'eip155',
        destination: Buffer.from(hexToBytes(MERCHANT_B_PAYOUT_DEST)),
        caip10: `eip155:1:${MERCHANT_B_PAYOUT_DEST}`,
        status: 'active',
        ownerSignature: '0x',
      });
      try {
        await expectRefused(create(base, 'test key'), 400, 'invalid_request', 'destination');
        const body = { ...base, destination: MERCHANT_B_PAYOUT_DEST };
        await create(body, 'test key').expect(201);
      } finally {
        await destinations.remove(second);
      }
    });

    it('keeps test and live keys on their own networks', async () => {
      const mainnet = { ...withWallet, network: 'base' };
      const refusals = [create(mainnet, 'test key'), create(withWallet, 'live key')];
      for (const res of await Promise.all(refusals.map((req) => req.expect(403)))) {
        expect(bodyOf<ErrorBody>(res).error.code).toBe('forbidden');
      }
      await create(mainnet, 'live key').expect(201);
    });

    it.each(callers)('gives the same payment for the same Idempotency-Key: %s', async (caller) => {
      const key = `one-call-${caller.replace(' ', '-')}`;
      const send = (amount: string): request.Test =>
        create({ ...withWallet, amount }, caller).set('Idempotency-Key', key);
      const first = bodyOf<PaymentViewBody>(await send('25000000').expect(201));
      const again = await send('25000000').expect(201);
      expect(bodyOf<PaymentViewBody>(again).id).toBe(first.id);
      const conflict = await send('26000000').expect(409);
      expect(bodyOf<ErrorBody>(conflict).error.code).toBe('idempotency_conflict');
    });
  });

  // -------------------------------------------------------------------------
  // 8. Webhook Endpoints Relay-Ping Flow (`WH-05`, `D-167`), Events & Resend
  // -------------------------------------------------------------------------
  it('WH-05 & D-167: webhook endpoint creation uses relay ping channel (zero KMS in api), event log & resend work', async () => {
    const endpointUrl = 'http://127.0.0.1:45555/webhooks';
    const epParams = { url: endpointUrl, types: ['payment.confirmed', 'payment.forwarded'] };
    const epSig = await signOwnerAction(
      app,
      ownerAToken,
      ownerA,
      'webhook_endpoint.create',
      epParams,
    );

    const relayResponder = (async (): Promise<void> => {
      for (let i = 0; i < 60; i += 1) {
        const rows: Array<{ id: string; data: { endpoint_id?: string } }> =
          await dataSource.query(
            `SELECT id, data FROM events WHERE type = 'webhook.ping' ORDER BY seq DESC LIMIT 1`,
          );
        const latest = rows[0];
        if (latest !== undefined && latest.data.endpoint_id !== undefined) {
          await dataSource.query(
            `UPDATE webhook_endpoints SET status = 'active' WHERE id = $1`,
            [latest.data.endpoint_id],
          );
          const msg = JSON.stringify({ ok: true, status_code: 200 });
          await redis.set(`webhook:ping:${latest.id}`, msg, 'EX', 60);
          await redis.publish(`webhook:ping:${latest.id}`, msg);
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();

    const [epCreateRes] = await Promise.all([
      request(app.getHttpServer())
        .post('/v2/webhook-endpoints')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({ ...epParams, ...epSig })
        .expect(201),
      relayResponder,
    ]);

    const epBody = bodyOf<{ id: string; status: string; types: string[] }>(epCreateRes);
    const endpointId = epBody.id;
    expect(epBody.status).toBe('active');
    expect(epBody.types).toEqual(['payment.confirmed', 'payment.forwarded']);

    const listEndpoints = async (): Promise<unknown[]> => {
      const res = await request(app.getHttpServer())
        .get('/v2/webhook-endpoints')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .expect(200);
      return bodyOf<{ data: unknown[] }>(res).data;
    };
    expect(await listEndpoints()).toEqual([
      expect.objectContaining({ id: endpointId, status: 'active' }),
    ]);

    // Unreachable ping -> 422 endpoint_unreachable
    const badUrl = 'http://127.0.0.1:45556/dead';
    const badSig = await signOwnerAction(app, ownerAToken, ownerA, 'webhook_endpoint.create', {
      url: badUrl,
    });
    const beforePingCount: Array<{ max_seq: string | null }> = await dataSource.query(
      `SELECT MAX(seq)::text AS max_seq FROM events WHERE type = 'webhook.ping'`,
    );
    const prevMaxSeq = Number(beforePingCount[0]?.max_seq ?? '0');

    const failRelayResponder = (async (): Promise<void> => {
      for (let i = 0; i < 60; i += 1) {
        const rows: Array<{ id: string }> = await dataSource.query(
          `SELECT id FROM events WHERE type = 'webhook.ping' AND seq > $1 ORDER BY seq DESC LIMIT 1`,
          [prevMaxSeq],
        );
        if (rows[0] !== undefined) {
          const msg = JSON.stringify({ ok: false, error: 'connection_refused' });
          await redis.set(`webhook:ping:${rows[0].id}`, msg, 'EX', 60);
          await redis.publish(`webhook:ping:${rows[0].id}`, msg);
          return;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    })();

    const [failRes] = await Promise.all([
      request(app.getHttpServer())
        .post('/v2/webhook-endpoints')
        .set('Authorization', `Bearer ${ownerAToken}`)
        .set('Origin', ORIGIN)
        .send({ url: badUrl, ...badSig })
        .expect(422),
      failRelayResponder,
    ]);
    expect(bodyOf<ErrorBody>(failRes).error.code).toBe('endpoint_unreachable');

    // Seed a failed delivery & verify GET /v2/events, GET /v2/events/:id, POST /v2/events/:id/resend
    const ev = must(
      await dataSource.getRepository(EventEntity).findOne({
        where: { merchantId: merchantAId, type: 'destination.changed' },
        order: { seq: 'DESC' },
      }),
      'destination.changed event',
    );

    const activeEp = await dataSource
      .getRepository(WebhookEndpointEntity)
      .findOneByOrFail({ id: endpointId });

    await dataSource.getRepository(WebhookDeliveryEntity).save({
      eventSeq: ev.seq,
      endpointId: activeEp.id,
      attempt: 5,
      status: 'failed',
      statusCode: 500,
      durationMs: 42,
      error: 'http_500',
      signerAddress: null,
    });

    const eventsListRes = await request(app.getHttpServer())
      .get('/v2/events')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    expect(bodyOf<{ data: unknown[] }>(eventsListRes).data.length).toBeGreaterThanOrEqual(1);

    const eventDetailRes = await request(app.getHttpServer())
      .get(`/v2/events/${ev.id}`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .expect(200);
    const eventDetail = bodyOf<{
      bodies: Record<string, string>;
      deliveries: Array<{ status: string }>;
    }>(eventDetailRes);
    expect(typeof eventDetail.bodies['2']).toBe('string');
    expect(eventDetail.deliveries[0]?.status).toBe('failed');

    const resendRes = await request(app.getHttpServer())
      .post(`/v2/events/${ev.id}/resend`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .send({ endpoint_id: endpointId })
      .expect(202);
    expect(bodyOf<{ deliveries: string[] }>(resendRes).deliveries).toHaveLength(1);

    // Delete endpoint using X-Zkpay-Action-* headers
    const delSig = await signOwnerAction(app, ownerAToken, ownerA, 'webhook_endpoint.delete', {
      endpoint_id: endpointId,
    });
    await request(app.getHttpServer())
      .delete(`/v2/webhook-endpoints/${endpointId}`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .set('Origin', ORIGIN)
      .set('X-Zkpay-Action-Nonce', delSig.action_nonce)
      .set('X-Zkpay-Action-Signature', delSig.action_signature)
      .expect(204);
    expect(await listEndpoints()).toEqual([]);
    const deleteAudit = await dataSource
      .getRepository(MerchantActionEntity)
      .findOneByOrFail({ merchantId: merchantAId, action: 'webhook_endpoint.delete' });
    expect(deleteAudit.params).toEqual({ endpoint_id: endpointId });
  });

  describe('API key last_used_at', () => {
    const readLastUsedAt = async (): Promise<Date | null> => {
      const rows: Array<{ last_used_at: Date | null }> = await dataSource.query(
        `SELECT last_used_at FROM api_keys WHERE prefix = $1`,
        [liveKeyA.split('_')[2]],
      );
      return must(rows[0], 'api key row').last_used_at;
    };
    const setLastUsedAt = (value: Date | null): Promise<unknown> =>
      dataSource.query(`UPDATE api_keys SET last_used_at = $2 WHERE prefix = $1`, [
        liveKeyA.split('_')[2],
        value,
      ]);
    const callWithKey = (): request.Test =>
      request(app.getHttpServer()).get('/v2/payments').set('Authorization', `Bearer ${liveKeyA}`);

    it('is written before the response when the stored value is over a minute old', async () => {
      const stale = new Date(Date.now() - 120_000);
      await setLastUsedAt(stale);
      await callWithKey().expect(200);
      expect((await readLastUsedAt())?.getTime()).toBeGreaterThan(stale.getTime() + 60_000);
    });

    it('costs no extra query when the key was used within the last minute', async () => {
      await setLastUsedAt(new Date(Date.now() - 5_000));
      const query = vi.spyOn(dataSource, 'query');
      try {
        await callWithKey().expect(200);
        const statements = query.mock.calls.map(([sql]) => sql);
        expect(statements.filter((sql) => sql.includes('last_used_at'))).toEqual([]);
      } finally {
        query.mockRestore();
      }
    });

    it('does not fail or hold up the request when the row is locked', async () => {
      await setLastUsedAt(null);
      const lock = dataSource.createQueryRunner();
      await lock.startTransaction();
      try {
        await lock.query(`SELECT 1 FROM api_keys WHERE prefix = $1 FOR UPDATE`, [
          liveKeyA.split('_')[2],
        ]);
        const startedAt = Date.now();
        await callWithKey().expect(200);
        expect(Date.now() - startedAt).toBeLessThan(4_000);
      } finally {
        await lock.rollbackTransaction();
        await lock.release();
      }
    });
  });

  // -------------------------------------------------------------------------
  // 9. Payment ID Hardening Regressions (quote_expiry overflow, kind validation,
  //    concurrent registration, EIP-55 asset & Crockford/zkpay1 search)
  // -------------------------------------------------------------------------
  it('ID-hardening: rejects >9999 quote_expiry cleanly, non-string kind, handles concurrent register & canonical filters', async () => {
    // 1. quote_expiry = 2^64 - 1 (exceeds RFC 3339 9999-12-31T23:59:59Z) -> clean 422, never 500
    const maxU64ExpiryId = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_ALT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 1_000_000n,
      quoteExpiry: (1n << 64n) - 1n,
      nonceByte: 0x71,
    });
    const expiryErr = await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: maxU64ExpiryId })
      .expect(422);
    expect(bodyOf<ErrorBody>(expiryErr).error.details?.['reason']).toBe(
      'quote_expiry_out_of_range',
    );

    // 2. Non-string kind -> clean 400 (never silently coerced)
    const nonStringKindId = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_ALT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 1_000_000n,
      nonceByte: 0x72,
    });
    await request(app.getHttpServer())
      .post('/v2/payments')
      .set('Authorization', `Bearer ${liveKeyA}`)
      .send({ id: nonStringKindId, kind: 123 })
      .expect(400);

    // 3. Concurrent duplicate POST /v2/payments by same merchant -> clean 201 + 200 (never 500)
    const raceId = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_ALT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 2_000_000n,
      nonceByte: 0x73,
    });
    const [race1, race2] = await Promise.all([
      request(app.getHttpServer())
        .post('/v2/payments')
        .set('Authorization', `Bearer ${liveKeyA}`)
        .send({ id: raceId }),
      request(app.getHttpServer())
        .post('/v2/payments')
        .set('Authorization', `Bearer ${liveKeyA}`)
        .send({ id: raceId }),
    ]);
    expect([race1.status, race2.status].sort((a, b) => a - b)).toEqual([200, 201]);

    // 4. EIP-55 checksummed ?asset= filter matches lowercase stored ERC-20 asset
    const checksumUsdc = 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
    const byChecksumAsset = await request(app.getHttpServer())
      .get(`/v2/payments?asset=${encodeURIComponent(checksumUsdc)}`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(
      bodyOf<{ data: Array<{ digest: string }> }>(byChecksumAsset).data.map((p) => p.digest),
    ).toContain(baseMainnetDigest);

    // 5. ?q=<full zkpay1...> resolves cleanly by digest
    const byFullId = await request(app.getHttpServer())
      .get(`/v2/payments?q=${encodeURIComponent(baseMainnetPaymentId)}`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(
      bodyOf<{ data: Array<{ digest: string }> }>(byFullId).data.map((p) => p.digest),
    ).toEqual([baseMainnetDigest]);

    // 6. ?q=<Crockford ref with spaces and lowercase> resolves cleanly
    const detail = await request(app.getHttpServer())
      .get(`/v2/payments/${baseMainnetPaymentId}`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    const refStr = bodyOf<{ ref: string }>(detail).ref;
    const spacedRef = refStr.replace('-', ' ').toLowerCase();
    const byCrockford = await request(app.getHttpServer())
      .get(`/v2/payments?q=${encodeURIComponent(spacedRef)}`)
      .set('Authorization', `Bearer ${liveKeyA}`)
      .expect(200);
    expect(
      bodyOf<{ data: Array<{ digest: string }> }>(byCrockford).data.map((p) => p.digest),
    ).toEqual([baseMainnetDigest]);

    // 7. ENABLED_NETWORKS="" fails closed (isNetworkEnabled === false for all networks)
    const emptyCfg = parseApiConfig({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      JWT_SECRET: 'e2e-test-jwt-secret-key-minimum-32-characters-long',
      IP_HASH_PEPPER: 'b'.repeat(64),
      ENABLED_NETWORKS: '',
    });
    expect(emptyCfg.enabledNetworks).toEqual([]);
    const closedRegistry = new RegistryProvider({
      nodeEnv: 'test',
      enabledNetworks: emptyCfg.enabledNetworks,
    });
    expect(closedRegistry.isNetworkEnabled('eip155:8453')).toBe(false);
  });

  it('never claims a payment that someone else registers between the lookup and the insert', async () => {
    const id = mintTestEvmPaymentId({
      chainIdHex: '0x2105',
      destination: MERCHANT_A_ALT_DEST,
      tokenAddress: BASE_MAINNET_USDC_ADDR,
      amount: 3_000_000n,
      nonceByte: 0x74,
    });
    const register = async (headers: Record<string, string>): Promise<request.Response> =>
      request(app.getHttpServer()).post('/v2/payments').set(headers).send({ id });

    const findOneBy = Reflect.get(Repository.prototype, 'findOneBy') as (
      this: Repository<ObjectLiteral>,
      where: unknown,
    ) => Promise<ObjectLiteral | null>;
    let winner: request.Response | undefined;
    const lookup = vi
      .spyOn(Repository.prototype, 'findOneBy')
      .mockImplementation(async function (this: Repository<ObjectLiteral>, where) {
        const found = await findOneBy.call(this, where);
        if (this.metadata.target === PaymentEntity && found === null && winner === undefined) {
          lookup.mockRestore();
          winner = await register({});
        }
        return found;
      });

    const loser = await register({ Authorization: `Bearer ${liveKeyA}` }).finally(() => {
      lookup.mockRestore();
    });

    expect(winner?.status).toBe(201);
    expect(loser.status).toBe(409);
    expect(bodyOf<ErrorBody>(loser).error.code).toBe('payment_already_registered');
    const stored = await dataSource
      .getRepository(PaymentEntity)
      .findOneByOrFail({ amount: '3000000' });
    expect(stored).toMatchObject({ merchantId: null, registeredVia: 'anonymous' });
  });

  it('D-180 scheme rotation: rejects closed schemes and stale anchors with SDK-upgrade guidance while keeping existing payments readable', async () => {
    const require = createRequire(import.meta.url);
    const basePath = require.resolve('@zkpay/registry/snapshot.json');
    const snap = JSON.parse(readFileSync(basePath, 'utf8')) as {
      assets: Array<Record<string, unknown>>;
      networks: Array<Record<string, unknown>>;
      schemeDeployments: Array<Record<string, unknown>>;
      specRef: Record<string, unknown>;
      webhookSigners: unknown[];
    };

    for (const dep of snap.schemeDeployments) {
      if (dep['scheme'] !== 'eip155/1') continue;
      if (dep['caip2'] === 'eip155:8453') {
        dep['status'] = 'issuance-closed';
        dep['anchor'] = EVM_FACTORY_ADDRESS;
      } else if (dep['caip2'] === 'eip155:1') {
        dep['status'] = 'issuance-closed';
        dep['anchor'] = EVM_FACTORY_ADDRESS;
      } else if (dep['caip2'] === 'eip155:56') {
        dep['status'] = 'recovery-only';
        dep['anchor'] = EVM_FACTORY_ADDRESS;
      } else if (dep['caip2'] === 'eip155:84532' || dep['caip2'] === 'eip155:11155111') {
        dep['status'] = 'active';
        dep['anchor'] = EVM_FACTORY_ADDRESS;
      }
    }
    snap.schemeDeployments.push({
      caip2: 'eip155:8453',
      scheme: 'eip155/2',
      anchor: '0x2222222222222222222222222222222222222222',
      treasury: '0x000000000000000000000000000000000000dEaD',
      status: 'active',
      deployBlock: 2,
      deployTx: `0x${'22'.repeat(32)}`,
    });

    const rotationRegistryPath = join(tempDir, 'rotation-registry.json');
    writeFileSync(rotationRegistryPath, JSON.stringify(snap), 'utf8');

    const rotationConfig = parseApiConfig({
      NODE_ENV: 'test',
      PORT: '0',
      DATABASE_URL,
      REDIS_URL,
      REGISTRY_OVERRIDE_PATH: rotationRegistryPath,
      JWT_SECRET: 'e2e-test-jwt-secret-key-minimum-32-characters-long',
      IP_HASH_PEPPER: 'b'.repeat(64),
      ENABLED_NETWORKS: 'eip155:1,eip155:56,eip155:8453,eip155:84532,eip155:11155111',
      ISSUANCE_CLOSED_NETWORKS: 'eip155:11155111',
    });
    const rotationRegistry = new RegistryProvider({
      overridePath: rotationRegistryPath,
      nodeEnv: 'test',
      enabledNetworks: rotationConfig.enabledNetworks,
    });
    const rotationRuntime = new ApiRuntimeService({
      config: rotationConfig,
      dataSource,
      redis,
      registry: rotationRegistry,
      readerOverrides: {
        'eip155:84532': createMockEoaEip155Reader(),
      },
    });
    const rotationApp = await createApiNestApp(rotationRuntime);

    try {
      const supersededId = mintTestEvmPaymentId({
        chainIdHex: '0x2105',
        destination: MERCHANT_A_ALT_DEST,
        tokenAddress: BASE_MAINNET_USDC_ADDR,
        amount: 1_000_000n,
        nonceByte: 0x81,
      });
      const supersededRes = await request(rotationApp.getHttpServer())
        .post('/v2/payments')
        .send({ id: supersededId })
        .expect(422);
      const supersededErr = bodyOf<ErrorBody>(supersededRes).error;
      expect(supersededErr.code).toBe('scheme_issuance_closed');
      expect(supersededErr.message).toContain('superseded by "eip155/2"');
      expect(supersededErr.message).toContain('Update @zkpay/sdk to the latest version.');
      expect(supersededErr.details).toEqual({
        scheme: 'eip155/1',
        network: 'eip155:8453',
        status: 'issuance-closed',
        replacement_scheme: 'eip155/2',
        action: 'upgrade_sdk',
        package: '@zkpay/sdk',
      });

      const sunsetId = mintTestEvmPaymentId({
        chainIdHex: '0x01',
        destination: MERCHANT_A_ALT_DEST,
        amount: 1_000_000n,
        nonceByte: 0x82,
      });
      const sunsetRes = await request(rotationApp.getHttpServer())
        .post('/v2/payments')
        .send({ id: sunsetId })
        .expect(422);
      const sunsetErr = bodyOf<ErrorBody>(sunsetRes).error;
      expect(sunsetErr.code).toBe('scheme_issuance_closed');
      expect(sunsetErr.details).toEqual({
        scheme: 'eip155/1',
        network: 'eip155:1',
        status: 'issuance-closed',
      });

      const recoveryId = mintTestEvmPaymentId({
        chainIdHex: '0x38',
        destination: MERCHANT_A_ALT_DEST,
        amount: 1_000_000n,
        nonceByte: 0x83,
      });
      const recoveryRes = await request(rotationApp.getHttpServer())
        .post('/v2/payments')
        .send({ id: recoveryId })
        .expect(422);
      const recoveryErr = bodyOf<ErrorBody>(recoveryRes).error;
      expect(recoveryErr.code).toBe('scheme_issuance_closed');
      expect(recoveryErr.details).toEqual({
        scheme: 'eip155/1',
        network: 'eip155:56',
        status: 'recovery-only',
      });

      const staleAnchorId = mintTestEvmPaymentId({
        chainIdHex: '0x014a34',
        destination: MERCHANT_A_ALT_DEST,
        tokenAddress: BASE_SEPOLIA_USDC_ADDR,
        amount: 1_000_000n,
        anchor: new Uint8Array(20).fill(0x99),
        nonceByte: 0x84,
      });
      const staleAnchorRes = await request(rotationApp.getHttpServer())
        .post('/v2/payments')
        .send({ id: staleAnchorId })
        .expect(422);
      const staleAnchorErr = bodyOf<ErrorBody>(staleAnchorRes).error;
      expect(staleAnchorErr.code).toBe('unsupported_anchor');
      expect(staleAnchorErr.message).toContain('Update @zkpay/sdk to the latest version.');
      expect(staleAnchorErr.details).toEqual({
        scheme: 'eip155/1',
        network: 'eip155:84532',
        expected_anchor: EVM_FACTORY_ADDRESS,
        action: 'upgrade_sdk',
        package: '@zkpay/sdk',
      });

      const envClosedNetworkId = mintTestEvmPaymentId({
        chainIdHex: '0xaa36a7',
        destination: MERCHANT_A_ALT_DEST,
        amount: 1_000_000n,
        nonceByte: 0x85,
      });
      const envClosedRes = await request(rotationApp.getHttpServer())
        .post('/v2/payments')
        .send({ id: envClosedNetworkId })
        .expect(422);
      const envClosedErr = bodyOf<ErrorBody>(envClosedRes).error;
      expect(envClosedErr.code).toBe('network_not_active');
      expect(envClosedErr.details).toEqual({
        network: 'eip155:11155111',
        reason: 'issuance_closed',
      });

      const existingRead = await request(rotationApp.getHttpServer())
        .get(`/v2/payments/${baseMainnetPaymentId}`)
        .expect(200);
      expect(bodyOf<PaymentViewBody>(existingRead).digest).toBe(baseMainnetDigest);
    } finally {
      await rotationRuntime.closeQueues();
      await rotationApp.close();
    }
  });

  describe('client identity behind Cloudflare', () => {
    const isReplayed = async (key: string, headers: Record<string, string>): Promise<boolean> => {
      const res = await request(app.getHttpServer())
        .post('/v2/payments')
        .set({ 'Idempotency-Key': key, ...headers })
        .send({})
        .expect(400);
      return res.headers['idempotent-replayed'] === 'true';
    };

    it('tells visitors apart by CF-Connecting-IP and ignores a forged X-Forwarded-For', async () => {
      const key = 'visitor-ipv4';
      expect(await isReplayed(key, { 'CF-Connecting-IP': '198.51.100.7' })).toBe(false);

      expect(
        await isReplayed(key, {
          'CF-Connecting-IP': '198.51.100.7',
          'X-Forwarded-For': '203.0.113.9',
        }),
      ).toBe(true);
      expect(await isReplayed(key, { 'CF-Connecting-IP': '198.51.100.8' })).toBe(false);
    });

    it('saves anonymous Idempotency-Key responses only on the route Cloudflare limits', async () => {
      const post = (path: string): request.Test =>
        request(app.getHttpServer()).post(path).set('Idempotency-Key', `anon-${path}`).send({});

      await post('/v2/payments').expect(400);
      const replay = await post('/v2/payments').expect(400);
      expect(replay.headers['idempotent-replayed']).toBe('true');
      await post('/v2/auth/session');
      const repeat = await post('/v2/auth/session');
      expect(repeat.headers['idempotent-replayed']).toBeUndefined();
    });

    it('counts every address of one IPv6 /64 as the same visitor', async () => {
      const key = 'visitor-ipv6';
      expect(await isReplayed(key, { 'CF-Connecting-IP': '2001:db8:1:2::1' })).toBe(false);

      expect(await isReplayed(key, { 'CF-Connecting-IP': '2001:db8:1:2:ffff::9' })).toBe(true);
      expect(await isReplayed(key, { 'CF-Connecting-IP': '2001:db8:1:3::1' })).toBe(false);
    });

    it('falls back to the connection address when the header is not an IP', async () => {
      const key = 'visitor-not-an-ip';
      expect(await isReplayed(key, { 'CF-Connecting-IP': 'not-an-ip' })).toBe(false);

      expect(await isReplayed(key, {})).toBe(true);
    });
  });
});
