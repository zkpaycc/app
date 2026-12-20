import 'reflect-metadata';
import { createServer, type Server, type ServerResponse } from 'node:http';
import { RegistryProvider } from '@app/chain';
import { checkDatabaseReadiness, createAppDataSource } from '@app/db';
import { parseApiConfig, type ApiConfig } from '@app/domain';
import { Redis } from 'ioredis';
import type { DataSource } from 'typeorm';

export interface RunningApiApp {
  readonly config: ApiConfig;
  readonly dataSource: DataSource;
  readonly redis: Redis;
  readonly registry: RegistryProvider;
  readonly server: Server;
  readonly port: number;
  shutdown(): Promise<void>;
}

export async function startApiProcess(
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<RunningApiApp> {
  const config = parseApiConfig(env);
  const registry = new RegistryProvider({
    ...(config.REGISTRY_OVERRIDE_PATH !== undefined
      ? { overridePath: config.REGISTRY_OVERRIDE_PATH }
      : {}),
    nodeEnv: config.NODE_ENV,
    enabledNetworks: config.enabledNetworks,
  });

  const dataSource = createAppDataSource(config.DATABASE_URL);
  await dataSource.initialize();

  const redis = new Redis(config.REDIS_URL, {
    maxRetriesPerRequest: 1,
    enableReadyCheck: true,
    lazyConnect: false,
  });

  const openSseStreams = new Set<ServerResponse>();
  let shuttingDown = false;

  const checkReady = async (): Promise<{
    readonly ok: boolean;
    readonly checks: Record<string, { readonly ok: boolean; readonly detail?: string }>;
  }> => {
    const db = await checkDatabaseReadiness(dataSource);
    let redisOk = false;
    let redisDetail: string | undefined;
    try {
      await redis.ping();
      redisOk = true;
    } catch (err) {
      redisDetail = err instanceof Error ? err.message : 'redis_ping_failed';
    }
    const ok = !shuttingDown && db.ok && redisOk;
    return {
      ok,
      checks: {
        postgres: { ok: db.ok, ...(db.reason !== undefined ? { detail: db.reason } : {}) },
        redis: { ok: redisOk, ...(redisDetail !== undefined ? { detail: redisDetail } : {}) },
      },
    };
  };

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/livez') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', role: 'api' }));
      return;
    }
    if (req.method === 'GET' && path === '/readyz') {
      checkReady()
        .then((result) => {
          res.writeHead(result.ok ? 200 : 503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: result.ok ? 'ready' : 'not_ready',
              role: 'api',
              checks: result.checks,
            }),
          );
        })
        .catch(() => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ status: 'not_ready', role: 'api' }));
        });
      return;
    }
    if (req.method === 'GET' && path === '/v2/registry') {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-zkpay-registry-sha256': registry.sha256,
        etag: `"${registry.sha256}"`,
      });
      res.end(registry.rawBytes);
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        error: { code: 'not_found', message: 'Route not found' },
      }),
    );
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.PORT, '0.0.0.0', () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : config.PORT;

  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const stream of openSseStreams) {
      stream.write('retry: 3000\n\n');
      stream.end();
    }
    openSseStreams.clear();
    await new Promise<void>((resolve) => {
      server.close(() => {
        resolve();
      });
    });
    await Promise.allSettled([redis.quit(), dataSource.destroy()]);
  };

  return { config, dataSource, redis, registry, server, port, shutdown };
}
