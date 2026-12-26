import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

interface JsonRpcCall {
  readonly id: number;
  readonly method: string;
  readonly params: readonly unknown[];
}

type Reply = { readonly result: unknown } | { readonly error: unknown };
export type Answer = (
  params: readonly unknown[],
  ask: () => Promise<Reply>,
) => Reply | Promise<Reply>;

const askNode: Answer = (_, ask) => ask();

export class RpcFaultProxy {
  private nodeUrl = '';
  private readonly answers = new Map<string, Answer>();
  private readonly preludes = new Map<string, () => unknown>();
  private readonly server = createServer((request, response) => {
    void this.handle(request).then(
      (replies) => response.end(JSON.stringify(replies)),
      () => response.writeHead(502).end(),
    );
  });

  constructor(private readonly afterSending: () => Promise<void>) {}

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}`;
  }

  async start(nodeUrl: string): Promise<void> {
    this.nodeUrl = nodeUrl;
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  resetFaults(): void {
    this.answers.clear();
    this.preludes.clear();
  }

  answer(method: string, answer: Answer | Reply): void {
    this.answers.set(method, typeof answer === 'function' ? answer : () => answer);
  }

  fail(method: string): void {
    this.answer(method, () => {
      throw new Error(`${method} is down`);
    });
  }

  beforeAnswering(method: string, act: () => unknown): void {
    this.preludes.set(method, act);
  }

  private async handle(request: IncomingMessage): Promise<unknown> {
    const body = (await json(request)) as JsonRpcCall | JsonRpcCall[];
    return Array.isArray(body)
      ? Promise.all(body.map((call) => this.reply(call)))
      : this.reply(body);
  }

  private async reply(call: JsonRpcCall): Promise<object> {
    const { id, method, params } = call;
    await this.preludes.get(method)?.();
    const answer = this.answers.get(method) ?? askNode;
    return { jsonrpc: '2.0', id, ...(await answer(params, () => this.passOn(call))) };
  }

  private async passOn(call: JsonRpcCall): Promise<Reply> {
    const response = await fetch(this.nodeUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(call),
    });
    const reply = (await response.json()) as Reply;
    if (call.method === 'eth_sendRawTransaction') await this.afterSending();
    return reply;
  }
}
