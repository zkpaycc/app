import { createServer, type Server } from 'node:http';

export interface ReadinessResult {
  readonly ok: boolean;
  readonly checks: Readonly<Record<string, { readonly ok: boolean; readonly detail?: string }>>;
}

export interface ProbeServerOptions {
  readonly role: string;
  readonly port: number;
  readonly host?: string;
  readonly checkReady: () => Promise<ReadinessResult>;
}

export interface RunningProbeServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

/**
 * Lightweight `/livez` and `/readyz` HTTP probe server shared by worker roles (`monitor`, `sweeper`, `relay`)
 * on an internal probe port (`API-01`, `D-137`).
 */
export async function startProbeServer(options: ProbeServerOptions): Promise<RunningProbeServer> {
  const host = options.host ?? (process.env['NODE_ENV'] === 'production' ? '0.0.0.0' : '127.0.0.1');
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'GET' && path === '/livez') {
      const body = JSON.stringify({ status: 'ok', role: options.role });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(body);
      return;
    }
    if (req.method === 'GET' && path === '/readyz') {
      options
        .checkReady()
        .then((result) => {
          const code = result.ok ? 200 : 503;
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: result.ok ? 'ready' : 'not_ready',
              role: options.role,
              checks: result.checks,
            }),
          );
        })
        .catch((err: unknown) => {
          res.writeHead(503, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'not_ready',
              role: options.role,
              error: err instanceof Error ? err.message : 'readiness_check_error',
            }),
          );
        });
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'not_found' }));
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr !== null ? addr.port : options.port;

  return {
    server,
    port: actualPort,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
