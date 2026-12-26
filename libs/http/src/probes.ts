import { createServer, type Server, type ServerResponse } from 'node:http';

export interface ReadinessResult {
  readonly ok: boolean;
  readonly checks: Readonly<Record<string, { readonly ok: boolean }>>;
}

export interface ProbeServerOptions {
  readonly role: string;
  readonly port: number;
  readonly host?: string;
  /** While this is false, `/livez` asks the platform to replace the process. */
  readonly isAlive: () => boolean;
  readonly checkReady: () => Promise<ReadinessResult>;
  /** For a check that failed itself. The caller of `/readyz` does not learn why. */
  readonly onError: (error: unknown) => void;
}

export interface RunningProbeServer {
  readonly server: Server;
  readonly port: number;
  close(): Promise<void>;
}

export async function startProbeServer(options: ProbeServerOptions): Promise<RunningProbeServer> {
  const host = options.host ?? (process.env['NODE_ENV'] === 'production' ? '0.0.0.0' : '127.0.0.1');
  const server = createServer((request, response) => {
    const path = request.method === 'GET' ? request.url?.split('?')[0] : undefined;
    if (path === '/livez') answerLiveness(response, options);
    else if (path === '/readyz') void answerReadiness(response, options);
    else answer(response, 404, { error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  return {
    server,
    port: typeof address === 'object' && address !== null ? address.port : options.port,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
}

function answerLiveness(response: ServerResponse, { role, isAlive }: ProbeServerOptions): void {
  const alive = isAlive();
  answer(response, alive ? 200 : 503, { status: alive ? 'ok' : 'hanging', role });
}

async function answerReadiness(
  response: ServerResponse,
  { role, checkReady, onError }: ProbeServerOptions,
): Promise<void> {
  try {
    const { ok, checks } = await checkReady();
    answer(response, ok ? 200 : 503, { status: ok ? 'ready' : 'not_ready', role, checks });
  } catch (error) {
    onError(error);
    answer(response, 503, { status: 'not_ready', role });
  }
}

function answer(response: ServerResponse, statusCode: number, body: object): void {
  response.writeHead(statusCode, { 'content-type': 'application/json' });
  response.end(JSON.stringify(body));
}
