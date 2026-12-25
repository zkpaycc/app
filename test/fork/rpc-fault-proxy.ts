import { createServer, type Server } from 'node:http';

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: unknown;
  readonly method?: string;
  readonly params?: readonly unknown[];
}

interface JsonRpcResponse {
  readonly jsonrpc?: string;
  readonly id?: unknown;
  result?: unknown;
  readonly error?: unknown;
}

type JsonRpcReply = Pick<JsonRpcResponse, 'result' | 'error'>;

interface RawRpcLog {
  readonly address?: string;
  readonly topics?: readonly string[];
  readonly data?: string;
  readonly transactionHash?: string;
  readonly logIndex?: string;
  readonly blockNumber?: string;
  readonly blockHash?: string;
  readonly transactionIndex?: string;
  readonly removed?: boolean;
}

interface RawRpcReceipt {
  readonly transactionHash?: string;
  readonly blockHash?: string;
  readonly blockNumber?: string;
  readonly status?: string;
  logs?: RawRpcLog[];
}

export interface RpcFaultProxyMetrics {
  requestsForwarded: number;
  nullBlocksInjected: number;
  leakedRevertedLogsInjected: number;
}

function parseHexBlockNumber(param: unknown): bigint | null {
  if (typeof param !== 'string' || !/^0x[0-9a-fA-F]+$/.test(param)) {
    return null;
  }
  return BigInt(param);
}

export class RpcFaultProxy {
  private readonly upstreamUrl: string;
  private server: Server | undefined;
  private boundUrl = '';

  private readonly remainingNullResponses = new Map<bigint, number>();
  private readonly leakedLogsByRevertedTx = new Map<string, RawRpcLog>();
  private readonly failingMethods = new Set<string>();
  private readonly replies = new Map<string, JsonRpcReply>();
  private readonly interruptions = new Map<string, () => unknown>();

  readonly metrics: RpcFaultProxyMetrics = {
    requestsForwarded: 0,
    nullBlocksInjected: 0,
    leakedRevertedLogsInjected: 0,
  };

  constructor(upstreamUrl: string) {
    this.upstreamUrl = upstreamUrl;
  }

  get url(): string {
    return this.boundUrl;
  }

  resetFaults(): void {
    this.remainingNullResponses.clear();
    this.leakedLogsByRevertedTx.clear();
    this.failingMethods.clear();
    this.replies.clear();
    this.interruptions.clear();
  }

  failMethods(...methods: readonly string[]): void {
    for (const method of methods) this.failingMethods.add(method);
  }

  answer(method: string, reply: JsonRpcReply): void {
    this.replies.set(method, reply);
  }

  /** Runs `act` before each of these calls reaches the node. */
  interrupt(method: string, act: () => unknown): void {
    this.interruptions.set(method, act);
  }

  injectNullBlocks(blockNumbers: readonly bigint[], failCount: number): void {
    for (const num of blockNumbers) {
      this.remainingNullResponses.set(num, failCount);
    }
  }

  injectLeakedLogOnRevertedTx(txHash: string, leakedLog: RawRpcLog): void {
    this.leakedLogsByRevertedTx.set(txHash.toLowerCase(), leakedLog);
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      req.on('end', () => {
        void this.handleHttpBody(Buffer.concat(chunks))
          .then((responseText) => {
            res.statusCode = 200;
            res.setHeader('content-type', 'application/json');
            res.end(responseText);
          })
          .catch((err: unknown) => {
            res.statusCode = 502;
            res.setHeader('content-type', 'application/json');
            res.end(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
              }),
            );
          });
      });
    });

    await new Promise<void>((resolve) => {
      this.server?.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });

    const addr = this.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    this.boundUrl = `http://127.0.0.1:${String(port)}`;
    return this.boundUrl;
  }

  async stop(): Promise<void> {
    if (this.server !== undefined) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => {
          resolve();
        });
      });
      this.server = undefined;
    }
  }

  private async handleHttpBody(rawBody: Buffer): Promise<string> {
    const parsed = JSON.parse(rawBody.toString('utf8')) as JsonRpcRequest | JsonRpcRequest[];
    const failing = [parsed].flat().find(({ method = '' }) => this.failingMethods.has(method));
    if (failing !== undefined) throw new Error(`${failing.method ?? ''} is down`);
    if (Array.isArray(parsed)) {
      const responses = await Promise.all(parsed.map((r) => this.handleSingle(r)));
      return JSON.stringify(responses);
    }
    const response = await this.handleSingle(parsed);
    return JSON.stringify(response);
  }

  private async handleSingle(rpcReq: JsonRpcRequest): Promise<JsonRpcResponse> {
    const method = rpcReq.method ?? '';
    const params = rpcReq.params ?? [];

    await this.interruptions.get(method)?.();
    const reply = this.replies.get(method);
    if (reply !== undefined) return { jsonrpc: '2.0', id: rpcReq.id, ...reply };

    if (method === 'eth_getBlockByNumber') {
      const targetHeight = parseHexBlockNumber(params[0]);
      if (targetHeight !== null) {
        const remaining = this.remainingNullResponses.get(targetHeight) ?? 0;
        if (remaining > 0) {
          this.remainingNullResponses.set(targetHeight, remaining - 1);
          this.metrics.nullBlocksInjected += 1;
          return { jsonrpc: '2.0', id: rpcReq.id, result: null };
        }
      }
    }

    this.metrics.requestsForwarded += 1;
    const upstreamRes = await fetch(this.upstreamUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(rpcReq),
    });
    const payload = (await upstreamRes.json()) as JsonRpcResponse;

    if (payload.error !== undefined) {
      return payload;
    }

    if (method === 'eth_getBlockReceipts' && Array.isArray(payload.result) && this.leakedLogsByRevertedTx.size > 0) {
      const receipts = payload.result as RawRpcReceipt[];
      for (const receipt of receipts) {
        const txHash = receipt.transactionHash?.toLowerCase();
        if (txHash === undefined) continue;
        const leaked = this.leakedLogsByRevertedTx.get(txHash);
        if (leaked !== undefined && receipt.status === '0x0') {
          receipt.logs = [...(receipt.logs ?? []), { ...leaked }];
          this.metrics.leakedRevertedLogsInjected += 1;
        }
      }
      return payload;
    }

    if (
      method === 'eth_getTransactionReceipt' &&
      typeof payload.result === 'object' &&
      payload.result !== null &&
      this.leakedLogsByRevertedTx.size > 0
    ) {
      const receipt = payload.result as RawRpcReceipt;
      const txHash = receipt.transactionHash?.toLowerCase();
      if (txHash !== undefined) {
        const leaked = this.leakedLogsByRevertedTx.get(txHash);
        if (leaked !== undefined && receipt.status === '0x0') {
          receipt.logs = [...(receipt.logs ?? []), { ...leaked }];
          this.metrics.leakedRevertedLogsInjected += 1;
        }
      }
    }

    return payload;
  }
}
