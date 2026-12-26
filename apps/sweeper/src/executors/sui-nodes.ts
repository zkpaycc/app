import {
  NodeRefusedError,
  RateLimitedError,
  type ProviderEntry,
  type RpcProviderPool,
} from '@app/chain';
import { cleanForeignText } from '@app/domain';
import { RpcError, SuiGrpcClient } from '@mysten/sui/grpc';
import { broadcast, type BroadcastResult } from '../broadcast.js';

const TRANSPORT = 'grpc';
const TOO_MANY_REQUESTS = 429;
/** How a node says no to what it was asked. Any other code is about the node itself. */
const REFUSALS: readonly string[] = ['INVALID_ARGUMENT', 'NOT_FOUND'];

export interface Refusal {
  readonly refusal: string;
}

type Question<T> = (client: SuiGrpcClient, signal: AbortSignal) => Promise<T>;

export class SuiNodes {
  private readonly clients = new Map<ProviderEntry, SuiGrpcClient>();

  constructor(private readonly pool: RpcProviderPool) {}

  async read<T>(label: string, question: Question<T>): Promise<T> {
    return this.pool.read(
      label,
      { methodClass: 'transaction', requireTransport: TRANSPORT },
      (provider, signal) => this.ask(provider, question, signal),
    );
  }

  /** Also asks the other nodes when one says no, as it may be behind them. */
  async consult<T extends object>(label: string, question: Question<T>): Promise<T | Refusal> {
    return this.pool.read<T | Refusal>(
      label,
      {
        methodClass: 'transaction',
        requireTransport: TRANSPORT,
        isInconclusive: (answer) => 'refusal' in answer,
      },
      (provider, signal) => this.ask(provider, question, signal).catch(refusalOf),
    );
  }

  broadcast<T>(question: Question<T>): Promise<BroadcastResult<T>> {
    return broadcast(this.pool.getProvidersForTransport(TRANSPORT), (provider, signal) =>
      this.ask(provider, question, signal),
    );
  }

  private async ask<T>(
    provider: ProviderEntry,
    question: Question<T>,
    signal: AbortSignal,
  ): Promise<T> {
    try {
      return await question(this.clientOf(provider), signal);
    } catch (error) {
      throw error instanceof RpcError ? toOwnError(error, provider) : error;
    }
  }

  private clientOf(provider: ProviderEntry): SuiGrpcClient {
    const known = this.clients.get(provider);
    if (known !== undefined) return known;
    const client = new SuiGrpcClient({
      baseUrl: provider.url,
      network: 'custom',
      meta: { ...provider.headers },
      fetch: fetchAnswer,
    });
    this.clients.set(provider, client);
    return client;
  }
}

function toOwnError({ code, message }: RpcError, { name }: ProviderEntry): Error {
  const text = cleanForeignText(message);
  if (REFUSALS.includes(code)) return new NodeRefusedError(text);
  return code === 'RESOURCE_EXHAUSTED' ? new RateLimitedError(name, text) : new Error(text);
}

/** The client would take the HTTP error of a gateway for a node that says no. */
async function fetchAnswer(...request: Parameters<typeof fetch>): Promise<Response> {
  const response = await fetch(...request);
  if (!response.ok && response.status !== TOO_MANY_REQUESTS) {
    throw new Error(`HTTP ${String(response.status)}`);
  }
  return response;
}

function refusalOf(error: unknown): Refusal {
  if (error instanceof NodeRefusedError) return { refusal: error.message };
  throw error;
}
