import { mapConcurrently } from '@app/domain';
import {
  askJsonRpc,
  askJsonRpcBatch,
  type JsonRpcBatchCall,
  type JsonRpcBatchItemResult,
} from './json-rpc.js';
import type { ProviderEntry } from './rpc-config.js';

const TRIED_AGAIN_AFTER_MS = 10 * 60_000;
const SINGLE_CALLS_AT_ONCE = 6;

/** Sends calls in one request, or one by one to a provider that takes no batches. */
export class JsonRpcBatches {
  private readonly refusedAt = new Map<ProviderEntry, number>();

  async ask<T>(
    provider: ProviderEntry,
    calls: readonly JsonRpcBatchCall[],
    signal: AbortSignal,
  ): Promise<JsonRpcBatchItemResult<T>[]> {
    if (this.mayTakeBatches(provider)) {
      const answers = await askJsonRpcBatch<T>(provider, calls, signal);
      if (answers !== undefined) return answers;
      this.refusedAt.set(provider, performance.now());
    }
    return mapConcurrently(calls, SINGLE_CALLS_AT_ONCE, (call) =>
      askJsonRpc<T>(provider, call, signal),
    );
  }

  private mayTakeBatches(provider: ProviderEntry): boolean {
    const refusedAt = this.refusedAt.get(provider) ?? -Infinity;
    return performance.now() - refusedAt >= TRIED_AGAIN_AFTER_MS;
  }
}
