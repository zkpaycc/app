import { cleanForeignText } from '@app/domain';
import type { ProviderEntry } from './rpc-config.js';
import {
  RateLimitedError,
  describeError,
  isRateLimit,
  rateLimitedResponse,
  toError,
  type RpcErrorObject,
} from './rpc-errors.js';

const OK = 200;
const TOO_MANY_REQUESTS = 429;
/** How providers turn down a batch: bad request, method not allowed, content too large. */
const BATCH_REFUSALS: readonly number[] = [400, 405, 413];

export interface JsonRpcBatchCall {
  readonly method: string;
  readonly params: readonly unknown[];
}

export type JsonRpcBatchItemResult<T = unknown> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: RpcErrorObject };

/** One answer for each call of a batch, in their order. */
export type BatchAnswers<Results extends readonly unknown[]> = {
  readonly [Index in keyof Results]: JsonRpcBatchItemResult<Results[Index]>;
};

interface JsonRpcAnswer {
  readonly id?: unknown;
  readonly result?: unknown;
  readonly error?: unknown;
}

export async function callJsonRpc<T>(
  provider: ProviderEntry,
  method: string,
  params: readonly unknown[],
  signal: AbortSignal,
): Promise<T> {
  return resultOf(await askJsonRpc<T>(provider, { method, params }, signal));
}

export function resultOf<T>(answer: JsonRpcBatchItemResult<T>): T {
  if (answer.ok) return answer.result;
  throw toError(answer.error);
}

export async function askJsonRpc<T>(
  provider: ProviderEntry,
  call: JsonRpcBatchCall,
  signal: AbortSignal,
): Promise<JsonRpcBatchItemResult<T>> {
  const { status, body } = await post(provider, toRequest(call, 1), signal);
  return readAnswer(provider.name, status, body);
}

/** Resolves to nothing when the provider takes no batches. */
export async function askJsonRpcBatch<T>(
  provider: ProviderEntry,
  calls: readonly JsonRpcBatchCall[],
  signal: AbortSignal,
): Promise<JsonRpcBatchItemResult<T>[] | undefined> {
  const { status, body } = await post(provider, calls.map(toRequest), signal);
  if (Array.isArray(body)) {
    const answers = new Map((body as JsonRpcAnswer[]).map((answer) => [answer.id, answer]));
    return calls.map((_, id) => readAnswer(provider.name, status, answers.get(id)));
  }
  const hasError = readError(provider.name, body) !== undefined;
  if (BATCH_REFUSALS.includes(status) || (status === OK && hasError)) return undefined;
  throw new Error(`HTTP ${String(status)} without a list of answers`);
}

function toRequest({ method, params }: JsonRpcBatchCall, id: number): object {
  return { jsonrpc: '2.0', id, method, params };
}

async function post(
  { name, url, headers }: ProviderEntry,
  body: unknown,
  signal: AbortSignal,
): Promise<{ readonly status: number; readonly body: unknown }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
    signal,
  });
  const text = await response.text();
  if (response.status === TOO_MANY_REQUESTS) throw rateLimitedResponse(name, response);
  return { status: response.status, body: parse(text) };
}

function parse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The error of the node comes before the HTTP status, as some send both. */
function readAnswer<T>(name: string, status: number, answer: unknown): JsonRpcBatchItemResult<T> {
  const error = readError(name, answer);
  if (error !== undefined) return { ok: false, error };
  if (status !== OK) throw new Error(`HTTP ${String(status)}`);
  const { result } = (answer ?? {}) as { readonly result?: T };
  if (result === undefined) throw new Error('The node sent no result');
  return { ok: true, result };
}

function readError(name: string, answer: unknown): RpcErrorObject | undefined {
  const { error: sent } = (answer ?? {}) as JsonRpcAnswer;
  if (typeof sent !== 'object' || sent === null) return undefined;
  const { code, message } = sent as { readonly code?: number; readonly message?: unknown };
  const error = {
    code,
    message: typeof message === 'string' ? cleanForeignText(message) : 'unknown',
  };
  if (isRateLimit(error)) throw new RateLimitedError(name, describeError(error));
  return error;
}
