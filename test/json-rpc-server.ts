import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

interface JsonRpcCall {
  readonly id: number;
  readonly method: string;
}

export interface JsonRpcTestServer {
  readonly url: string;
  readonly requests: { readonly method: string; readonly headers: IncomingHttpHeaders }[];
  /** It fails a call to any other method. */
  answers: Readonly<Partial<Record<string, { result: unknown } | { error: unknown }>>>;
  close(): void;
}

export async function startJsonRpcServer(): Promise<JsonRpcTestServer> {
  const server = createServer((request, response) => {
    void json(request).then((body) => {
      const calls = [body as JsonRpcCall | JsonRpcCall[]].flat();
      const { answers, requests } = started;
      requests.push(...calls.map(({ method }) => ({ method, headers: request.headers })));
      const replies = calls.map(({ id, method }) => ({ jsonrpc: '2.0', id, ...answers[method] }));
      response.writeHead(calls.every(({ method }) => method in answers) ? 200 : 502);
      response.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const started: JsonRpcTestServer = {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    requests: [],
    answers: {},
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return started;
}
