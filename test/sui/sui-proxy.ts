import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';

/** An answer of null cuts the connection. */
type Handler = (method: string, pass: () => Promise<Response>) => Promise<Response | null>;

const passOn: Handler = (_, pass) => pass();

const GRPC_STATUS = { INVALID_ARGUMENT: '3', NOT_FOUND: '5' };

export class SuiProxy {
  readonly calls: { readonly method: string; readonly headers: IncomingHttpHeaders }[] = [];
  handle: Handler = passOn;

  private constructor(
    private readonly server: Server,
    readonly url: string,
  ) {}

  static async start(nodeUrl: string): Promise<SuiProxy> {
    const server = createServer();
    await once(server.listen(0, '127.0.0.1'), 'listening');
    const { port } = server.address() as AddressInfo;
    const proxy = new SuiProxy(server, `http://127.0.0.1:${String(port)}`);
    server.on('request', (request, response) => {
      const { url: path = '', headers } = request;
      const method = path.split('/').at(-1) ?? '';
      proxy.calls.push({ method, headers });
      const pass = async (): Promise<Response> =>
        fetch(`${nodeUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': headers['content-type'] ?? '' },
          body: await buffer(request),
        });
      void proxy.handle(method, pass).then(async (answer) => {
        if (answer === null) {
          response.destroy();
          return;
        }
        response.writeHead(answer.status, [...answer.headers.entries()].flat());
        response.end(Buffer.from(await answer.arrayBuffer()));
      });
    });
    return proxy;
  }

  recover(): void {
    this.handle = passOn;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }
}

export const failing = (method: string): Handler => answering(method, () => null);

export function failingFirst(count: number, failed: string): Handler {
  let left = count;
  return (method, pass) => {
    if (method !== failed || left === 0) return pass();
    left -= 1;
    return Promise.resolve(null);
  };
}

export const answeringHttp = (method: string, status: number): Handler =>
  answering(method, () => new Response(null, { status }));

export const refusing = (
  method: string,
  status: keyof typeof GRPC_STATUS = 'INVALID_ARGUMENT',
): Handler =>
  answering(
    method,
    () =>
      new Response(null, {
        headers: {
          'content-type': 'application/grpc-web+proto',
          'grpc-status': GRPC_STATUS[status],
          'grpc-message': 'unknown%00object',
        },
      }),
  );

export const losingAnswers =
  (lost: string): Handler =>
  async (method, pass) => {
    const answer = await pass();
    return method === lost ? null : answer;
  };

/** Takes texts of one length only, as the answer also holds how long its parts are. */
export const rewriting =
  (rewritten: string, before: string, after: string): Handler =>
  async (method, pass) => {
    const answer = await pass();
    if (method !== rewritten) return answer;
    const body = Buffer.from(await answer.arrayBuffer()).toString('latin1');
    return new Response(Buffer.from(body.replaceAll(before, after), 'latin1'), answer);
  };

export function interrupting(interrupted: string, act: () => Promise<void>): Handler {
  let acting: Promise<void> | undefined;
  return async (method, pass) => {
    if (method === interrupted) await (acting ??= act());
    return pass();
  };
}

function answering(answered: string, answer: () => Response | null): Handler {
  return (method, pass) => (method === answered ? Promise.resolve(answer()) : pass());
}
