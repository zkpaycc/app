import 'reflect-metadata';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { RegistryProvider } from '@app/chain';
import { createAppDataSource } from '@app/db';
import { API_ERROR_CODES, KNOWN_EVENT_TYPES, parseApiConfig } from '@app/domain';
import { NestFactory } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule, type OpenAPIObject } from '@nestjs/swagger';
import { Redis } from 'ioredis';
import { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { ApiErrorEnvelopeDto } from './dto.js';
import { OpenApiDocsModule } from './openapi-docs.module.js';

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

/**
 * Generates the canonical OpenAPI 3.1.0 document (including `webhooks` and open enum `x-known-values`)
 * without requiring live Postgres or Redis connections (`API-07`, `WH-01`).
 */
export async function buildOpenApiDocument(): Promise<OpenAPIObject> {
  const config = parseApiConfig({
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://zkpay:zkpay@127.0.0.1:5432/zkpay',
    REDIS_URL: 'redis://127.0.0.1:6379',
    JWT_SECRET: '0'.repeat(48),
    IP_HASH_PEPPER: 'a'.repeat(64),
  });
  const registry = new RegistryProvider({ nodeEnv: 'test' });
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
    const docConfig = new DocumentBuilder()
      .setOpenAPIVersion('3.1.0')
      .setTitle('zkpay API v2')
      .setDescription(
        'The zkpay HTTP API and the signed webhook events it sends. Networks, accounts and assets are CAIP-2, CAIP-10 and CAIP-19 strings. Every enum is open, so accept values you do not know.',
      )
      .setVersion('2.0.0')
      .addServer('https://api.zkpay.cc', 'Production (live + testnet via strict key mode isolation)')
      .addBearerAuth({
        type: 'http',
        scheme: 'bearer',
        description: 'Merchant API key (`zk_live_...` / `zk_test_...`) or operational wallet session JWT',
      })
      .build();

    const doc = SwaggerModule.createDocument(app, docConfig, {
      extraModels: [ApiErrorEnvelopeDto],
    });

    // Attach open-enum `x-known-values` metadata for additive compatibility checks (`ARCH-05`, `API-07`)
    const schemas = (doc.components?.schemas ?? {}) as Record<string, Record<string, unknown>>;
    const errBody = schemas['ApiErrorBodyDto'] as { properties?: Record<string, Record<string, unknown>> } | undefined;
    if (errBody?.properties?.['code'] !== undefined) {
      errBody.properties['code']['x-known-values'] = Object.values(API_ERROR_CODES).sort();
    }
    const payWebhook = schemas['PaymentWebhookEnvelopeDto'] as { properties?: Record<string, Record<string, unknown>> } | undefined;
    if (payWebhook?.properties?.['type'] !== undefined) {
      payWebhook.properties['type']['x-known-values'] = [...KNOWN_EVENT_TYPES].sort();
    }

    return sortObjectKeysDeep(doc) as OpenAPIObject;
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
