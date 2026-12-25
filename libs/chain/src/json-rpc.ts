import type {
  JsonRpcBatchCall,
  JsonRpcBatchItemResult,
  ProviderEntry,
} from './provider-pool.js';
import {
  ContractCallError,
  NodeRefusedError,
  RateLimitedError,
  isContractFailure,
  isRateLimitRpcError,
  rateLimitedResponse,
  type RpcErrorObject,
} from './rpc-errors.js';

const INTERNAL_ERROR = -32603;

interface JsonRpcAnswer<T> {
  readonly result?: T;
  readonly error?: RpcErrorObject;
}

export async function callJsonRpc<T>(
  provider: ProviderEntry,
  method: string,
  params: readonly unknown[],
  signal: AbortSignal,
  fetchFn: typeof fetch = fetch,
): Promise<T> {
  const answer = await askJsonRpc<T>(provider, { method, params }, signal, fetchFn);
  if (answer.ok) return answer.result;
  throw toError(answer.error);
}

/** The error of the node comes before the HTTP status, as some send both. */
export async function askJsonRpc<T>(
  { name, url, headers }: ProviderEntry,
  { method, params }: JsonRpcBatchCall,
  signal: AbortSignal,
  fetchFn: typeof fetch,
): Promise<JsonRpcBatchItemResult<T>> {
  const response = await fetchFn(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal,
  });
  if (response.status === 429) throw rateLimitedResponse(name, response);
  const { result, error } = parseAnswer<T>(await response.text());
  if (error !== undefined) {
    if (isContractFailure(error) || !isRateLimitRpcError(error)) return { ok: false, error };
    throw new RateLimitedError(name, describeError(error));
  }
  if (!response.ok) throw new Error(`HTTP ${String(response.status)}`);
  if (result === undefined) throw new Error('The node sent no result');
  return { ok: true, result };
}

function parseAnswer<T>(body: string): JsonRpcAnswer<T> {
  try {
    const answer = JSON.parse(body) as JsonRpcAnswer<T> | null;
    return typeof answer?.error === 'string' ? {} : (answer ?? {});
  } catch {
    return {};
  }
}

function toError(error: RpcErrorObject): Error {
  if (isContractFailure(error)) return new ContractCallError(error.message);
  const text = describeError(error);
  return error.code === INTERNAL_ERROR ? new Error(text) : new NodeRefusedError(text);
}

function describeError({ code, message = 'unknown' }: RpcErrorObject): string {
  return `RPC error ${String(code ?? '')}: ${message}`;
}
