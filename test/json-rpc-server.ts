import { once } from 'node:events';
import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { setTimeout as sleep } from 'node:timers/promises';

interface JsonRpcCall {
  readonly id: number;
  readonly method: string;
  readonly params: readonly never[];
}

export type JsonRpcAnswer = { readonly result: unknown } | { readonly error: unknown };

export interface JsonRpcTestServer {
  readonly url: string;
  readonly requests: {
    readonly method: string;
    readonly params: readonly unknown[];
    readonly headers: IncomingHttpHeaders;
  }[];
  /** How many calls came with each HTTP request. */
  readonly batchSizes: number[];
  /** It fails a call to any other method. */
  answers: Readonly<Partial<Record<string, JsonRpcAnswer | ((...params: never[]) => JsonRpcAnswer)>>>;
  /** Takes the place of the answers to a whole HTTP request while it returns something. */
  refuse: ((batchSize: number) => HttpRefusal | undefined) | undefined;
  delayMs: number;
  close(): void;
}

export interface HttpRefusal {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export async function startJsonRpcServer(): Promise<JsonRpcTestServer> {
  const server = createServer((request, response) => {
    void json(request).then(async (body) => {
      const calls = [body as JsonRpcCall | JsonRpcCall[]].flat();
      started.batchSizes.push(calls.length);
      started.requests.push(
        ...calls.map(({ method, params }) => ({ method, params, headers: request.headers })),
      );
      await sleep(started.delayMs);
      const refusal = started.refuse?.(calls.length);
      if (refusal !== undefined) {
        response.writeHead(refusal.status, refusal.headers);
        response.end(JSON.stringify(refusal.body ?? {}));
        return;
      }
      const replies = calls.map((call) => ({ jsonrpc: '2.0', id: call.id, ...answerTo(call) }));
      response.writeHead(calls.every(({ method }) => method in started.answers) ? 200 : 502);
      response.end(JSON.stringify(Array.isArray(body) ? replies : replies[0]));
    });
  });
  const answerTo = ({ method, params }: JsonRpcCall): JsonRpcAnswer | undefined => {
    const answer = started.answers[method];
    return typeof answer === 'function' ? answer(...params) : answer;
  };
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const started: JsonRpcTestServer = {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    requests: [],
    batchSizes: [],
    answers: {},
    refuse: undefined,
    delayMs: 0,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return started;
}
