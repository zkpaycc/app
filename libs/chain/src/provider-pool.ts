import { readFileSync } from 'node:fs';
import type {
  Eip155Reader,
  SolanaAccountInfo,
  SolanaReader,
  SuiBalanceBreakdown,
  SuiCoinObject,
  SuiObjectInfo,
  SuiPackageInfo,
  SuiReader,
} from '@zkpay/core';
import { createSolanaRpcReader } from '@zkpay/family-solana';
import { createSuiGraphqlReader } from '@zkpay/family-sui';
import { z } from 'zod';

export type RpcMethodClass = 'head' | 'block' | 'trace';

export const METHOD_TIMEOUT_MS: Readonly<Record<RpcMethodClass, number>> = {
  head: 2_000,
  block: 10_000,
  trace: 30_000,
};

const FORBIDDEN_WRITE_METHODS = new Set([
  'eth_sendRawTransaction',
  'eth_sendTransaction',
  'sendTransaction',
  'sendRawTransaction',
  'sui_executeTransactionBlock',
  'ExecuteTransaction',
  'broadcast_tx_sync',
  'broadcast_tx_commit',
  'broadcast_tx_async',
]);

export class ReadOnlyProviderError extends Error {
  readonly method: string;

  constructor(method: string) {
    super(`MON-03 read-only provider pool refuses write/broadcast RPC method "${method}"`);
    this.name = 'ReadOnlyProviderError';
    this.method = method;
  }
}

export class HashDisagreementError extends Error {
  readonly network: string;
  readonly height: bigint;

  constructor(network: string, height: bigint, hashes: readonly string[]) {
    super(
      `Head quorum hash disagreement on ${network} at height ${height.toString(10)}: ${hashes.join(' vs ')}`,
    );
    this.name = 'HashDisagreementError';
    this.network = network;
    this.height = height;
  }
}

export class AllProvidersFailedError extends Error {
  readonly network: string;
  readonly method: string;
  readonly errors: readonly string[];

  constructor(network: string, method: string, errors: readonly string[]) {
    super(
      `All RPC providers failed for ${network} (${method}): ${errors.join('; ') || 'no healthy providers'}`,
    );
    this.name = 'AllProvidersFailedError';
    this.network = network;
    this.method = method;
    this.errors = errors;
  }
}

export function isRateLimitRpcError(
  err: { readonly code?: number; readonly message?: string } | undefined,
): boolean {
  if (err === undefined) return false;
  if (err.code === -32011 || err.code === -32005 || err.code === -32097 || err.code === 429) {
    return true;
  }
  const msg = err.message ?? '';
  return /rate.?limit|request limit|too many requests|throttle|compute units per second/i.test(msg);
}

class RateLimitedError extends Error {
  readonly providerName: string;
  readonly retryAfterMs: number | undefined;

  constructor(providerName: string, detail: string, retryAfterMs?: number) {
    super(`Rate limited by ${providerName}: ${detail}`);
    this.name = 'RateLimitedError';
    this.providerName = providerName;
    this.retryAfterMs = retryAfterMs;
  }
}

function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (headerVal === null || headerVal.trim().length === 0) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(30_000, Math.max(1_000, Math.ceil(seconds * 1_000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(30_000, Math.max(1_000, delta));
    }
  }
  return undefined;
}

const ProviderCapabilitiesSchema = z
  .object({
    trace: z.boolean().default(false),
    archive: z.boolean().default(false),
    blockReceipts: z.boolean().optional(),
    maxBatchSize: z.number().int().positive().optional(),
    maxLogRange: z.number().int().positive().default(2_000),
    maxOrList: z.number().int().positive().default(200),
    rateLimitRps: z.number().positive().optional(),
  })
  .loose();

const ProviderEntrySchema = z.object({
  name: z.string().min(1),
  url: z.url(),
  headers: z.record(z.string(), z.string()).optional(),
  capabilities: ProviderCapabilitiesSchema.default({
    trace: false,
    archive: false,
    maxLogRange: 2_000,
    maxOrList: 200,
  }),
});

const RpcConfigFileSchema = z.object({
  networks: z.record(z.string(), z.array(ProviderEntrySchema).min(1)),
});

export type ProviderCapabilities = z.infer<typeof ProviderCapabilitiesSchema>;
export type ProviderEntry = z.infer<typeof ProviderEntrySchema>;
export type RpcConfigFile = z.infer<typeof RpcConfigFileSchema>;

export function parseRpcConfigFile(path: string): RpcConfigFile {
  const raw = readFileSync(path, 'utf8');
  return RpcConfigFileSchema.parse(JSON.parse(raw));
}

export function validateRpcConfigForEnabledNetworks(
  config: RpcConfigFile,
  enabledNetworks: readonly string[],
): void {
  for (const network of enabledNetworks) {
    const list = config.networks[network];
    if (list === undefined || list.length === 0) {
      throw new Error(`RPC config missing providers for enabled network "${network}"`);
    }
  }
}

interface BreakerState {
  window: boolean[]; // true = success, false = failure; bounded to 20 entries
  openUntilMs: number;
  halfOpenProbing: boolean;
}

export interface ProviderMetricSnapshot {
  readonly name: string;
  readonly calls: number;
  readonly errors: number;
  readonly strikes: number;
  readonly openBreakers: readonly RpcMethodClass[];
}

export interface RpcProviderPoolOptions {
  readonly network: string;
  readonly providers: readonly ProviderEntry[];
  readonly timeoutsMs?: Partial<Readonly<Record<RpcMethodClass, number>>>;
  readonly breakerOpenDurationMs?: number;
  readonly nowFn?: () => number;
  readonly fetchFn?: typeof fetch;
  readonly jitterMs?: number;
}

export interface CallOptions {
  readonly methodClass: RpcMethodClass;
  readonly requireTrace?: boolean;
  readonly requireArchive?: boolean;
  readonly requireCapability?: string;
  /** Number of logical RPC calls charged to the provider's `rateLimitRps` token bucket (default `1`). */
  readonly rateLimitCost?: number;
}

export interface JsonRpcBatchCall {
  readonly method: string;
  readonly params: readonly unknown[];
}

export interface JsonRpcBatchItemError {
  readonly code?: number;
  readonly message?: string;
}

export type JsonRpcBatchItemResult<T = unknown> =
  | { readonly ok: true; readonly result: T }
  | { readonly ok: false; readonly error: JsonRpcBatchItemError };

/**
 * Multi-provider read-only RPC pool (`MON-03`):
 * - Per-method-class timeouts (`head` 2 s, `block` 10 s, `trace` 30 s).
 * - Per-(provider, methodClass) sliding-window circuit breaker (10/20 failures -> open 30 s).
 * - Capability filtering (`trace`, `archive`, open family flags like `internalTx`).
 * - Automatic read failover with jittered backoff; STRICTLY refuses write/broadcast methods.
 * - Head quorum (`quorumTip`, `quorumFinalHead`, `quorumBlockHash`).
 */
export class RpcProviderPool {
  readonly network: string;
  readonly providers: readonly ProviderEntry[];
  private readonly timeouts: Readonly<Record<RpcMethodClass, number>>;
  private readonly breakerOpenDurationMs: number;
  private readonly nowFn: () => number;
  private readonly fetchFn: typeof fetch;
  private readonly jitterMs: number;
  private readonly breakers = new Map<string, BreakerState>();
  private readonly metrics = new Map<string, { calls: number; errors: number; strikes: number }>();
  private readonly unsupportedCapabilities = new Map<string, Set<string>>();
  private readonly rateNextAllowedMs = new Map<string, number>();
  private readonly rateLimitState = new Map<string, { cooldownUntilMs: number; streak: number }>();

  constructor(options: RpcProviderPoolOptions) {
    if (options.providers.length === 0) {
      throw new Error(`RpcProviderPool for ${options.network} requires at least one provider`);
    }
    this.network = options.network;
    this.providers = options.providers;
    this.timeouts = {
      head: options.timeoutsMs?.head ?? METHOD_TIMEOUT_MS.head,
      block: options.timeoutsMs?.block ?? METHOD_TIMEOUT_MS.block,
      trace: options.timeoutsMs?.trace ?? METHOD_TIMEOUT_MS.trace,
    };
    this.breakerOpenDurationMs = options.breakerOpenDurationMs ?? 30_000;
    this.nowFn = options.nowFn ?? (() => Date.now());
    this.fetchFn = options.fetchFn ?? fetch;
    this.jitterMs = options.jitterMs ?? 25;

    for (const p of this.providers) {
      this.metrics.set(p.name, { calls: 0, errors: 0, strikes: 0 });
    }
  }

  private breakerKey(providerName: string, methodClass: RpcMethodClass): string {
    return `${providerName}\0${methodClass}`;
  }

  private getBreaker(providerName: string, methodClass: RpcMethodClass): BreakerState {
    const key = this.breakerKey(providerName, methodClass);
    let state = this.breakers.get(key);
    if (state === undefined) {
      state = { window: [], openUntilMs: 0, halfOpenProbing: false };
      this.breakers.set(key, state);
    }
    return state;
  }

  private isProviderCallable(providerName: string, methodClass: RpcMethodClass): boolean {
    const now = this.nowFn();
    const rl = this.rateLimitState.get(providerName);
    if (rl !== undefined && rl.cooldownUntilMs > now) {
      return false;
    }
    const st = this.getBreaker(providerName, methodClass);
    if (st.openUntilMs <= now) {
      if (st.openUntilMs > 0 && !st.halfOpenProbing) {
        st.halfOpenProbing = true;
      }
      return true;
    }
    return false;
  }

  private recordRateLimit(providerName: string, retryAfterMs?: number): void {
    const prev = this.rateLimitState.get(providerName);
    const streak = (prev?.streak ?? 0) + 1;
    const cooldownMs =
      retryAfterMs !== undefined
        ? retryAfterMs
        : Math.min(15_000, 1_500 * 2 ** Math.min(4, streak - 1));
    this.rateLimitState.set(providerName, {
      cooldownUntilMs: this.nowFn() + cooldownMs,
      streak,
    });
  }

  private recordResult(providerName: string, methodClass: RpcMethodClass, ok: boolean): void {
    if (ok) {
      this.rateLimitState.delete(providerName);
    }
    const metric = this.metrics.get(providerName);
    if (metric !== undefined) {
      metric.calls += 1;
      if (!ok) metric.errors += 1;
    }

    const st = this.getBreaker(providerName, methodClass);
    if (st.halfOpenProbing) {
      st.halfOpenProbing = false;
      if (ok) {
        st.openUntilMs = 0;
        st.window = [true];
        return;
      }
      st.openUntilMs = this.nowFn() + this.breakerOpenDurationMs;
      return;
    }

    st.window.push(ok);
    if (st.window.length > 20) {
      st.window.shift();
    }
    const failures = st.window.filter((v) => !v).length;
    if (st.window.length >= 10 && failures >= 10) {
      st.openUntilMs = this.nowFn() + this.breakerOpenDurationMs;
    }
  }

  recordStrike(providerName: string): void {
    const metric = this.metrics.get(providerName);
    if (metric !== undefined) {
      metric.strikes += 1;
    }
  }

  /** Dynamically marks a runtime capability (e.g. `blockReceipts`, `batch`) unsupported on a provider. */
  markCapabilityUnsupported(providerName: string, capability: string): void {
    let set = this.unsupportedCapabilities.get(providerName);
    if (set === undefined) {
      set = new Set<string>();
      this.unsupportedCapabilities.set(providerName, set);
    }
    set.add(capability);
  }

  isCapabilitySupported(providerName: string, capability: string): boolean {
    const disabled = this.unsupportedCapabilities.get(providerName);
    if (disabled?.has(capability) === true) return false;
    const provider = this.providers.find((p) => p.name === providerName);
    if (provider === undefined) return false;
    const val = (provider.capabilities as Record<string, unknown>)[capability];
    return val !== false;
  }

  hasAnyProviderWithCapability(capability: string): boolean {
    return this.providers.some((p) => this.isCapabilitySupported(p.name, capability));
  }

  getMaxBatchSize(): number {
    let min = 24;
    for (const p of this.providers) {
      const cap = p.capabilities.maxBatchSize;
      if (typeof cap === 'number' && cap > 0 && cap < min) {
        min = cap;
      }
    }
    return min;
  }

  private async waitForRateLimit(provider: ProviderEntry, cost = 1): Promise<void> {
    const rps = provider.capabilities.rateLimitRps;
    if (rps === undefined || rps <= 0) return;

    const now = this.nowFn();
    const prevTat = this.rateNextAllowedMs.get(provider.name) ?? now;
    const startMs = Math.max(now, prevTat);
    const emissionMs = Math.ceil((cost / rps) * 1000);
    this.rateNextAllowedMs.set(provider.name, startMs + emissionMs);

    const sleepMs = startMs - now;
    if (sleepMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, sleepMs);
      });
    }
  }

  getMetrics(): ProviderMetricSnapshot[] {
    const now = this.nowFn();
    return this.providers.map((p) => {
      const m = this.metrics.get(p.name) ?? { calls: 0, errors: 0, strikes: 0 };
      const openBreakers: RpcMethodClass[] = [];
      for (const mc of ['head', 'block', 'trace'] as const) {
        const st = this.breakers.get(this.breakerKey(p.name, mc));
        if (st !== undefined && st.openUntilMs > now) {
          openBreakers.push(mc);
        }
      }
      return {
        name: p.name,
        calls: m.calls,
        errors: m.errors,
        strikes: m.strikes,
        openBreakers,
      };
    });
  }

  private eligibleProviders(options: CallOptions): ProviderEntry[] {
    return this.providers.filter((p) => {
      if (options.requireTrace === true && !p.capabilities.trace) return false;
      if (options.requireArchive === true && !p.capabilities.archive) return false;
      if (options.requireCapability !== undefined) {
        if (!this.isCapabilitySupported(p.name, options.requireCapability)) return false;
        const capVal = (p.capabilities as Record<string, unknown>)[options.requireCapability];
        if (options.requireCapability !== 'blockReceipts' && capVal !== true) return false;
      }
      return this.isProviderCallable(p.name, options.methodClass);
    });
  }

  /**
   * Executes a read operation against eligible healthy providers with failover, timeout enforcement,
   * and response validation. Never retries writes.
   */
  async read<T>(
    label: string,
    options: CallOptions,
    fn: (provider: ProviderEntry, signal: AbortSignal) => Promise<T>,
    validate?: (value: T) => boolean,
  ): Promise<{ readonly value: T; readonly providerName: string }> {
    if (FORBIDDEN_WRITE_METHODS.has(label)) {
      throw new ReadOnlyProviderError(label);
    }

    const candidates = this.eligibleProviders(options);
    const errors: string[] = [];
    const timeoutMs = this.timeouts[options.methodClass];

    for (let i = 0; i < candidates.length; i += 1) {
      const provider = candidates[i];
      if (provider === undefined) continue;
      if (i > 0 && this.jitterMs > 0) {
        const delay = Math.floor(Math.random() * this.jitterMs);
        if (delay > 0) {
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delay);
          });
        }
      }

      const controller = new AbortController();
      const timer = setTimeout(() => {
        controller.abort(new Error(`RPC timeout (${String(timeoutMs)}ms) on ${provider.name}`));
      }, timeoutMs);

      try {
        await this.waitForRateLimit(provider, options.rateLimitCost ?? 1);
        const value = await fn(provider, controller.signal);
        if (validate !== undefined && !validate(value)) {
          throw new Error(`Invalid RPC response from ${provider.name} for ${label}`);
        }
        this.recordResult(provider.name, options.methodClass, true);
        return { value, providerName: provider.name };
      } catch (err) {
        if (err instanceof RateLimitedError) {
          this.recordRateLimit(provider.name, err.retryAfterMs);
        }
        this.recordResult(provider.name, options.methodClass, false);
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearTimeout(timer);
      }
    }

    throw new AllProvidersFailedError(this.network, label, errors);
  }

  /**
   * Performs a validated JSON-RPC POST call (refusing all write/broadcast methods).
   */
  async jsonRpc<T>(
    method: string,
    params: readonly unknown[],
    options: CallOptions,
    validate?: (result: T) => boolean,
  ): Promise<{ readonly value: T; readonly providerName: string }> {
    if (FORBIDDEN_WRITE_METHODS.has(method)) {
      throw new ReadOnlyProviderError(method);
    }

    return this.read<T>(
      method,
      options,
      async (provider, signal) => {
        const response = await this.fetchFn(provider.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
          signal,
        });
        if (response.status === 429) {
          throw new RateLimitedError(
            provider.name,
            'HTTP 429',
            parseRetryAfterMs(response.headers.get('retry-after')),
          );
        }
        if (!response.ok) {
          throw new Error(`HTTP ${String(response.status)}`);
        }
        const payload = (await response.json()) as {
          result?: T;
          error?: { code?: number; message?: string };
        };
        if (payload.error !== undefined) {
          if (isRateLimitRpcError(payload.error)) {
            throw new RateLimitedError(
              provider.name,
              `RPC ${String(payload.error.code ?? '')}: ${payload.error.message ?? 'rate limited'}`,
            );
          }
          throw new Error(
            `RPC error ${String(payload.error.code ?? '')}: ${payload.error.message ?? 'unknown'}`,
          );
        }
        if (payload.result === undefined) {
          throw new Error('Missing JSON-RPC result');
        }
        return payload.result;
      },
      validate,
    );
  }

  /**
   * Executes a JSON-RPC 2.0 HTTP batch request in one round-trip (cutting HTTP request counts
   * and public RPC rate-limit pressure by 4x-16x). Refuses all write/broadcast methods, maps
   * responses back by `id`, and automatically falls back to individual calls if a provider rejects
   * HTTP batching.
   */
  async jsonRpcBatch<T = unknown>(
    calls: readonly JsonRpcBatchCall[],
    options: CallOptions,
  ): Promise<{ readonly results: readonly JsonRpcBatchItemResult<T>[]; readonly providerName: string }> {
    if (calls.length === 0) {
      return { results: [], providerName: this.providers[0]?.name ?? 'none' };
    }
    for (const c of calls) {
      if (FORBIDDEN_WRITE_METHODS.has(c.method)) {
        throw new ReadOnlyProviderError(c.method);
      }
    }

    const { value, providerName } = await this.read<readonly JsonRpcBatchItemResult<T>[]>(
      `batch(${calls.map((c) => c.method).slice(0, 3).join(',')})`,
      { ...options, rateLimitCost: calls.length },
      async (provider, signal) => {
        if (!this.isCapabilitySupported(provider.name, 'batch')) {
          return this.runIndividualCallsOnProvider<T>(provider, calls, signal);
        }

        const payload = calls.map((c, idx) => ({
          jsonrpc: '2.0' as const,
          id: idx,
          method: c.method,
          params: c.params,
        }));

        const response = await this.fetchFn(provider.url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            ...(provider.headers ?? {}),
          },
          body: JSON.stringify(payload),
          signal,
        });

        if (response.status === 429) {
          throw new RateLimitedError(
            provider.name,
            'HTTP 429',
            parseRetryAfterMs(response.headers.get('retry-after')),
          );
        }
        // Provider explicitly rejects batch payloads -> cache fallback and run individually
        if (response.status === 400 || response.status === 405) {
          this.markCapabilityUnsupported(provider.name, 'batch');
          return this.runIndividualCallsOnProvider<T>(provider, calls, signal);
        }
        if (!response.ok) {
          throw new Error(`HTTP ${String(response.status)}`);
        }

        const parsed: unknown = await response.json();
        if (!Array.isArray(parsed)) {
          if (
            typeof parsed === 'object' &&
            parsed !== null &&
            'error' in parsed &&
            isRateLimitRpcError((parsed as { error?: { code?: number; message?: string } }).error)
          ) {
            const errObj = (parsed as { error?: { code?: number; message?: string } }).error;
            throw new RateLimitedError(
              provider.name,
              `RPC ${String(errObj?.code ?? '')}: ${errObj?.message ?? 'rate limited'}`,
            );
          }
          this.markCapabilityUnsupported(provider.name, 'batch');
          return this.runIndividualCallsOnProvider<T>(provider, calls, signal);
        }

        const byId = new Map<
          number,
          { readonly result?: T; readonly error?: { readonly code?: number; readonly message?: string } }
        >();
        for (const item of parsed as Array<{
          readonly id?: number;
          readonly result?: T;
          readonly error?: { readonly code?: number; readonly message?: string };
        }>) {
          if (typeof item.id === 'number') {
            byId.set(item.id, item);
          }
        }

        const out: JsonRpcBatchItemResult<T>[] = [];
        for (let i = 0; i < calls.length; i += 1) {
          const item = byId.get(i);
          if (item === undefined) {
            out.push({ ok: false, error: { message: 'missing_batch_item' } });
          } else if (item.error !== undefined) {
            if (isRateLimitRpcError(item.error)) {
              throw new RateLimitedError(
                provider.name,
                `batch item RPC ${String(item.error.code ?? '')}: ${item.error.message ?? 'rate limited'}`,
              );
            }
            out.push({ ok: false, error: item.error });
          } else if (item.result === undefined) {
            out.push({ ok: false, error: { message: 'missing_result' } });
          } else {
            out.push({ ok: true, result: item.result });
          }
        }
        return out;
      },
    );
    return { results: value, providerName };
  }

  private async runIndividualCallsOnProvider<T>(
    provider: ProviderEntry,
    calls: readonly JsonRpcBatchCall[],
    signal: AbortSignal,
  ): Promise<readonly JsonRpcBatchItemResult<T>[]> {
    const out: JsonRpcBatchItemResult<T>[] = [];
    for (let i = 0; i < calls.length; i += 1) {
      const c = calls[i];
      if (c === undefined) continue;
      if (i > 0) {
        await this.waitForRateLimit(provider, 1);
      }
      const response = await this.fetchFn(provider.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(provider.headers ?? {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: i, method: c.method, params: c.params }),
        signal,
      });
      if (response.status === 429) {
        throw new RateLimitedError(
          provider.name,
          'HTTP 429',
          parseRetryAfterMs(response.headers.get('retry-after')),
        );
      }
      if (!response.ok) {
        throw new Error(`HTTP ${String(response.status)}`);
      }
      const payload = (await response.json()) as {
        result?: T;
        error?: { code?: number; message?: string };
      };
      if (payload.error !== undefined) {
        if (isRateLimitRpcError(payload.error)) {
          throw new RateLimitedError(
            provider.name,
            `RPC ${String(payload.error.code ?? '')}: ${payload.error.message ?? 'rate limited'}`,
          );
        }
        out.push({ ok: false, error: payload.error });
      } else if (payload.result === undefined) {
        out.push({ ok: false, error: { message: 'missing_result' } });
      } else {
        out.push({ ok: true, result: payload.result });
      }
    }
    return out;
  }

  /**
   * Head quorum: lowest tip reported across all healthy providers (`MON-03`).
   */
  async quorumTip(
    fetchTip: (provider: ProviderEntry, signal: AbortSignal) => Promise<bigint>,
  ): Promise<bigint> {
    const results = await this.queryAllHealthy('head', fetchTip);
    if (results.length === 0) {
      throw new AllProvidersFailedError(this.network, 'quorumTip', ['no healthy providers']);
    }
    let min = results[0]?.value ?? 0n;
    for (const r of results) {
      if (r.value < min) min = r.value;
    }
    return min;
  }

  /**
   * Final-head quorum: lowest final head across at least `minAgree` healthy providers
   * (defaults to `min(2, providers.length)` so multi-provider production enforces >=2 while
   * single-node local Anvil/Sui devnet works seamlessly).
   */
  async quorumFinalHead(
    fetchFinal: (provider: ProviderEntry, signal: AbortSignal) => Promise<bigint>,
    minAgree = Math.min(2, this.providers.length),
  ): Promise<bigint> {
    const results = await this.queryAllHealthy('head', fetchFinal);
    if (results.length < minAgree) {
      throw new AllProvidersFailedError(this.network, 'quorumFinalHead', [
        `only ${String(results.length)} healthy provider(s), need ${String(minAgree)}`,
      ]);
    }
    let min = results[0]?.value ?? 0n;
    for (const r of results) {
      if (r.value < min) min = r.value;
    }
    return min;
  }

  /**
   * Requires `minAgree` healthy providers to return the EXACT same block hash at `height`
   * before confirming transfers (`MON-03`). Throws `HashDisagreementError` on mismatch.
   */
  async quorumBlockHash(
    height: bigint,
    fetchHash: (provider: ProviderEntry, signal: AbortSignal) => Promise<string | null>,
    minAgree = Math.min(2, this.providers.length),
  ): Promise<string> {
    const results = await this.queryAllHealthy('head', fetchHash);
    const nonNull = results
      .map((r) => r.value?.toLowerCase())
      .filter((h): h is string => h !== undefined && h.length > 0);
    if (nonNull.length < minAgree) {
      throw new AllProvidersFailedError(this.network, 'quorumBlockHash', [
        `only ${String(nonNull.length)} provider(s) returned hash, need ${String(minAgree)}`,
      ]);
    }
    const unique = new Set(nonNull);
    if (unique.size > 1) {
      throw new HashDisagreementError(this.network, height, [...unique]);
    }
    const agreed = nonNull[0];
    if (agreed === undefined) {
      throw new AllProvidersFailedError(this.network, 'quorumBlockHash', ['empty hash']);
    }
    return agreed;
  }

  private async queryAllHealthy<T>(
    methodClass: RpcMethodClass,
    fn: (provider: ProviderEntry, signal: AbortSignal) => Promise<T>,
  ): Promise<Array<{ readonly providerName: string; readonly value: T }>> {
    const candidates = this.eligibleProviders({ methodClass });
    const timeoutMs = this.timeouts[methodClass];
    const settled = await Promise.all(
      candidates.map(async (provider) => {
        const controller = new AbortController();
        const timer = setTimeout(() => {
          controller.abort(new Error(`RPC timeout on ${provider.name}`));
        }, timeoutMs);
        try {
          const value = await fn(provider, controller.signal);
          this.recordResult(provider.name, methodClass, true);
          return { providerName: provider.name, value };
        } catch {
          this.recordResult(provider.name, methodClass, false);
          return null;
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    const out: Array<{ readonly providerName: string; readonly value: T }> = [];
    for (const item of settled) {
      if (item !== null) {
        out.push({ providerName: item.providerName, value: item.value });
      }
    }
    return out;
  }
}

function hexToUint8Array(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function uint8ArrayToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString('hex')}`;
}

/**
 * Builds a `@zkpay/core` `Eip155Reader` backed by a read-only `RpcProviderPool`.
 */
export function createPoolEip155Reader(pool: RpcProviderPool): Eip155Reader {
  return {
    async getCode(address: string): Promise<Uint8Array> {
      const { value } = await pool.jsonRpc<string>(
        'eth_getCode',
        [address, 'latest'],
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return hexToUint8Array(value);
    },
    async getBalance(address: string): Promise<bigint> {
      const { value } = await pool.jsonRpc<string>(
        'eth_getBalance',
        [address, 'latest'],
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return BigInt(value);
    },
    async call(params): Promise<Uint8Array> {
      const callObj: Record<string, string> = {
        to: params.to,
        data: uint8ArrayToHex(params.data),
      };
      let overrides: Record<string, Record<string, string>> | undefined;
      if (params.stateOverride !== undefined) {
        overrides = {};
        for (const [addr, entry] of Object.entries(params.stateOverride)) {
          const mapped: Record<string, string> = {};
          if (entry.balance !== undefined) mapped['balance'] = `0x${entry.balance.toString(16)}`;
          if (entry.code !== undefined) mapped['code'] = uint8ArrayToHex(entry.code);
          overrides[addr] = mapped;
        }
      }
      const rpcParams: unknown[] =
        overrides !== undefined ? [callObj, 'latest', overrides] : [callObj, 'latest'];
      const { value } = await pool.jsonRpc<string>(
        'eth_call',
        rpcParams,
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return hexToUint8Array(value);
    },
  };
}

/**
 * Builds a `@zkpay/core` `SolanaReader` backed by a read-only `RpcProviderPool`.
 */
export function createPoolSolanaReader(pool: RpcProviderPool): SolanaReader {
  return {
    async getGenesisHash(): Promise<string> {
      const { value } = await pool.read(
        'getGenesisHash',
        { methodClass: 'head' },
        async (provider) => {
          const reader = createSolanaRpcReader([provider.url]);
          return reader.getGenesisHash();
        },
      );
      return value;
    },
    async getAccountInfo(address: string): Promise<SolanaAccountInfo | null> {
      const { value } = await pool.read(
        'getAccountInfo',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSolanaRpcReader([provider.url]);
          return reader.getAccountInfo(address);
        },
      );
      return value;
    },
    async getBalance(address: string): Promise<bigint> {
      const { value } = await pool.read(
        'getBalance',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSolanaRpcReader([provider.url]);
          return reader.getBalance(address);
        },
      );
      return value;
    },
    async getTokenAccountBalance(ata: string): Promise<bigint | null> {
      const { value } = await pool.read(
        'getTokenAccountBalance',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSolanaRpcReader([provider.url]);
          return reader.getTokenAccountBalance(ata);
        },
      );
      return value;
    },
    async getSignaturesForAddress(
      address: string,
      opts?: { readonly limit?: number },
    ): Promise<readonly string[]> {
      const { value } = await pool.read(
        'getSignaturesForAddress',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSolanaRpcReader([provider.url]);
          return reader.getSignaturesForAddress(address, opts);
        },
      );
      return value;
    },
  };
}

/**
 * Builds a `@zkpay/core` `SuiReader` backed by a read-only `RpcProviderPool` (GraphQL endpoint).
 */
export function createPoolSuiReader(pool: RpcProviderPool): SuiReader {
  return {
    async chainIdentifier(): Promise<string> {
      const { value } = await pool.read(
        'sui_chainIdentifier',
        { methodClass: 'head' },
        async (provider) => {
          const reader = createSuiGraphqlReader([provider.url]);
          return reader.chainIdentifier();
        },
      );
      return value;
    },
    async getPackage(packageId: string): Promise<SuiPackageInfo | null> {
      const { value } = await pool.read(
        'sui_getPackage',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSuiGraphqlReader([provider.url]);
          return reader.getPackage(packageId);
        },
      );
      return value;
    },
    async getObject(objectId: string): Promise<SuiObjectInfo | null> {
      const { value } = await pool.read(
        'sui_getObject',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSuiGraphqlReader([provider.url]);
          return reader.getObject(objectId);
        },
      );
      return value;
    },
    async getBalance(owner: string, coinType: string): Promise<SuiBalanceBreakdown> {
      const { value } = await pool.read(
        'sui_getBalance',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSuiGraphqlReader([provider.url]);
          return reader.getBalance(owner, coinType);
        },
      );
      return value;
    },
    async listCoins(owner: string, coinType: string): Promise<readonly SuiCoinObject[]> {
      const { value } = await pool.read(
        'sui_listCoins',
        { methodClass: 'block' },
        async (provider) => {
          const reader = createSuiGraphqlReader([provider.url]);
          return reader.listCoins(owner, coinType);
        },
      );
      return value;
    },
  };
}
