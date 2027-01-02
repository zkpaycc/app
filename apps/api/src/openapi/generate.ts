import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { parseApiConfig } from '@app/domain';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { ApiErrorEnvelopeDto } from './errors.dto.js';
import { OpenApiDocsModule } from './openapi-docs.module.js';

type PathsObject = OpenAPIObject['paths'];
type PathItemObject = PathsObject[string];

const TAGS = [
  ['Payments', 'Create payments and see what has arrived.'],
  ['Webhooks', 'Manage the endpoints that get your signed events.'],
  ['Events', 'See what zkpay sent to your endpoints, and send it again.'],
  ['Reference', 'Look up the networks and assets that zkpay knows, and this document.'],
  ['Exports', 'Download your payments as a file for your bookkeeping.'],
  ['Account', 'Manage your account, destinations, API keys and team.'],
  ['Sign-in', 'Sign in with a wallet, and get the texts that the owner wallet signs.'],
  ['System', 'Check that the API is up.'],
] as const;

function tagRank(pathItem: PathItemObject): number {
  const [tag] = pathItem.get?.tags ?? pathItem.post?.tags ?? pathItem.delete?.tags ?? [];
  const rank = TAGS.findIndex(([name]) => name === tag);
  if (rank === -1) throw new Error(`No place in the OpenAPI document for tag "${String(tag)}"`);
  return rank;
}

function orderPathsByTag(declared: PathsObject, sorted: PathsObject): PathsObject {
  return Object.fromEntries(
    Object.keys(declared)
      .map((path) => [path, sorted[path] ?? {}] as const)
      .sort(([, a], [, b]) => tagRank(a) - tagRank(b)),
  );
}

function sortObjectKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortObjectKeysDeep);
  }
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    const record = value as Record<string, unknown>;
    for (const k of Object.keys(record).sort()) {
      const v = record[k];
      if (v !== undefined) {
        out[k] = sortObjectKeysDeep(v);
      }
    }
    return out;
  }
  return value;
}

export async function buildOpenApiDocument(): Promise<OpenAPIObject> {
  const config = parseApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://zkpay:zkpay@127.0.0.1:5432/zkpay',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: '0'.repeat(48),
    IP_HASH_PEPPER: 'a'.repeat(64),
  });
  const registry = new RegistryProvider();
  const stubRuntime = new ApiRuntimeService({
    config,
    dataSource: createAppDataSource(config.DATABASE_URL),
    redis: new Redis(config.REDIS_URL, { lazyConnect: true }),
    registry,
  });

  const app = await NestFactory.create(OpenApiDocsModule.register(stubRuntime), {
    logger: false,
  });
  try {
    const builder = new DocumentBuilder()
      .setOpenAPIVersion('3.1.0')
      .setTitle('zkpay API v2')
      .setDescription(
        'zkpay is software for taking crypto payments. Your customer pays a contract that can only pay you, and zkpay never holds or controls the money. This document describes the HTTP API and the signed webhook events. Networks, accounts and assets are CAIP-2, CAIP-10 and CAIP-19 ids, amounts are digits in the smallest unit of the asset, and times are in UTC. New fields, values and event types can be added at any time, so accept ones you do not know.',
      )
      .setVersion('2.0.0')
      .setContact('zkpay', 'https://zkpay.cc/support', 'support@zkpay.cc')
      .setTermsOfService('https://zkpay.cc/terms')
      .setExternalDoc('Guides', 'https://docs.zkpay.cc')
      .addServer(
        'https://api.zkpay.cc',
        'The only server. A `zk_test_` key works with testnets, a `zk_live_` key with mainnets.',
      )
      .addBearerAuth(
        {
          type: 'http',
          bearerFormat: 'API key',
          description: 'An API key of your account: `zk_test_...` for testnets, `zk_live_...` for mainnets. Each route names the scope that the key needs.',
        },
        'apiKey',
      )
      .addBearerAuth(
        { type: 'http', description: 'The token of a wallet sign-in, from `POST /v2/auth/session`.' },
        'session',
      )
      .addGlobalResponse({
        status: 'default',
        type: ApiErrorEnvelopeDto,
        description: 'Every error has this body. On 429 and 503, `Retry-After` says when to try again.',
        headers: {
          'Retry-After': { description: 'How many seconds to wait before you try again. Only on 429 and 503.', schema: { type: 'integer', example: 30 } },
        },
      });
    for (const [name, description] of TAGS) builder.addTag(name, description);
    const docConfig = builder.build();

    const doc = SwaggerModule.createDocument(app, docConfig, {
      extraModels: [ApiErrorEnvelopeDto],
      autoTagControllers: false,
    });

    const webhooks = (doc as OpenAPIObject & {
      webhooks?: Record<string, Record<string, { responses?: Record<string, unknown> }>>;
    }).webhooks;
    if (webhooks !== undefined) {
      for (const pathItem of Object.values(webhooks)) {
        for (const operation of Object.values(pathItem)) {
          if (operation.responses !== undefined) {
            delete operation.responses['default'];
          }
        }
      }
    }

    const sorted = sortObjectKeysDeep(doc) as OpenAPIObject;
    return { ...sorted, paths: orderPathsByTag(doc.paths, sorted.paths) };
  } finally {
    await app.close();
  }
}

async function runCli(): Promise<void> {
  const doc = await buildOpenApiDocument();
  const here = dirname(fileURLToPath(import.meta.url));
  const outPath = resolve(here, '../../openapi.json');
  writeFileSync(outPath, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
  process.stdout.write(`Wrote OpenAPI ${doc.openapi} document to ${outPath}\n`);
}

const isDirectExec =
  process.argv[1] !== undefined &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectExec) {
  runCli().catch((err: unknown) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
