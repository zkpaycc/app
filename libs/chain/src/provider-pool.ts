import { readFileSync } from 'node:fs';
import { PROVIDER_AUTH_VARIABLE, type AuthHeaders } from '@app/domain';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import { z } from 'zod';

const RPC_METHOD_CLASSES = [
  'head',
  'block',
  'fullBlock',
  'finality',
  'transaction',
  'trace',
] as const;

export type RpcMethodClass = (typeof RPC_METHOD_CLASSES)[number];

export const METHOD_TIMEOUT_MS: Readonly<Record<RpcMethodClass, number>> = {
  head: 2_000,
  block: 10_000,
  fullBlock: 10_000,
  finality: 5_000,
  transaction: 10_000,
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

interface RateLimitDetails {
  readonly retryAfterMs?: number | undefined;
  /** The provider said only the called method is used up. */
  readonly methodOnly?: boolean;
}

export class RateLimitedError extends Error {
  readonly providerName: string;
  readonly retryAfterMs: number | undefined;
  readonly methodOnly: boolean;

  constructor(providerName: string, detail: string, limit: RateLimitDetails = {}) {
    super(`Rate limited by ${providerName}: ${detail}`);
    this.name = 'RateLimitedError';
    this.providerName = providerName;
    this.retryAfterMs = limit.retryAfterMs;
    this.methodOnly = limit.methodOnly ?? false;
  }
}

function rateLimitedResponse(providerName: string, { headers }: Response): RateLimitedError {
  const methodCallsLeft = headers.get('x-ratelimit-method-remaining');
  return new RateLimitedError(providerName, 'HTTP 429', {
    retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
    methodOnly: methodCallsLeft !== null && Number(methodCallsLeft) <= 0,
  });
}

export function parseRetryAfterMs(headerVal: string | null): number | undefined {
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

const ProviderTransportSchema = z.enum(['json-rpc', 'grpc', 'graphql', 'rest']);
export type ProviderTransport = z.infer<typeof ProviderTransportSchema>;

const ProviderEntrySchema = z.object({
  name: z.string().min(1),
  url: z.url(),
  /** Optional explicit wire transport (`'json-rpc'`, `'grpc'`, `'graphql'`, `'rest'`). */
  transport: ProviderTransportSchema.optional(),
  headers: z.record(z.string(), z.string()).optional(),
  /** Environment variable with the key as `<header>: <key>`, so the key stays out of this file. */
  auth: z.string().regex(PROVIDER_AUTH_VARIABLE).optional(),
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

export function parseRpcConfigJson(rawJson: string): RpcConfigFile {
  return RpcConfigFileSchema.parse(JSON.parse(rawJson));
}

export function parseRpcConfigFile(path: string): RpcConfigFile {
  const raw = readFileSync(path, 'utf8');
  return parseRpcConfigJson(raw);
}

function withAuthHeaders(
  config: RpcConfigFile,
  providerAuth: Readonly<Record<string, AuthHeaders>>,
): RpcConfigFile {
  const authorize = (network: string, provider: ProviderEntry): ProviderEntry => {
    if (provider.auth === undefined) return provider;
    const authHeaders = providerAuth[provider.auth];
    if (authHeaders === undefined) {
      throw new Error(
        `Config error: provider "${provider.name}" on ${network} needs ${provider.auth}, which is not set`,
      );
    }
    return { ...provider, headers: { ...provider.headers, ...authHeaders } };
  };
  return {
    networks: Object.fromEntries(
      Object.entries(config.networks).map(([network, providers]) => [
        network,
        providers.map((provider) => authorize(network, provider)),
      ]),
    ),
  };
}

export function loadRpcConfig(options: {
  readonly rpcConfigJson?: string | undefined;
  readonly rpcConfigPath?: string | undefined;
  readonly providerAuth?: Readonly<Record<string, AuthHeaders>>;
  readonly enabledNetworks?: readonly string[];
  readonly resolveTransport?: (caip2: string, url: string) => ProviderTransport | undefined;
}): RpcConfigFile | undefined {
  if (options.rpcConfigJson !== undefined && options.rpcConfigJson.trim().length > 0) {
    return withAuthHeaders(parseRpcConfigJson(options.rpcConfigJson), options.providerAuth ?? {});
  }
  if (options.rpcConfigPath !== undefined && options.rpcConfigPath.trim().length > 0) {
    return withAuthHeaders(parseRpcConfigFile(options.rpcConfigPath), options.providerAuth ?? {});
  }
  if (options.enabledNetworks !== undefined && options.enabledNetworks.length > 0) {
    const networks: Record<string, ProviderEntry[]> = {};
    for (const caip2 of options.enabledNetworks) {
      const urls = getPublicRpcs(caip2);
      if (urls.length === 0) continue;
      networks[caip2] = urls.map((url, idx) => {
        const transport = options.resolveTransport?.(caip2, url);
        return {
          name: `public-${String(idx + 1)}`,
          url,
          ...(transport !== undefined ? { transport } : {}),
          capabilities: {
            trace: false,
            archive: false,
            maxLogRange: 2_000,
            maxOrList: 200,
          },
        };
      });
    }
    if (Object.keys(networks).length > 0) {
      return { networks };
    }
  }
  return undefined;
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
  /** Per provider; the one of `methodClass` when left out. */
  readonly timeoutMs?: number;
  readonly requireTrace?: boolean;
  readonly requireArchive?: boolean;
  readonly requireCapability?: string;
  /** Restricts provider selection to endpoints speaking this wire transport (or untagged endpoints). JSON-RPC calls default to `json-rpc`. */
  readonly requireTransport?: ProviderTransport;
  /** Number of logical RPC calls charged to the provider's `rateLimitRps` token bucket (default `1`). */
  readonly rateLimitCost?: number;
  /**
   * Whether a value only shows that the provider does not know better yet. The next one is asked, the
   * circuit breaker does not count it as a failure, and it is returned when no provider knows better.
   */
  readonly isInconclusive?: (value: unknown) => boolean;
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
 * - Per-method-class timeouts (`head` 2 s, `finality` 5 s, `trace` 30 s, others 10 s).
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
  /** Where the next stream starts among the providers of its transport. */
  private firstForStream = 0;
  private readonly rateNextAllowedMs = new Map<string, number>();
  /** Keyed by provider, or by provider and method when only that method is limited. */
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
      fullBlock: options.timeoutsMs?.fullBlock ?? METHOD_TIMEOUT_MS.fullBlock,
      finality: options.timeoutsMs?.finality ?? METHOD_TIMEOUT_MS.finality,
      transaction: options.timeoutsMs?.transaction ?? METHOD_TIMEOUT_MS.transaction,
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

  private methodLimitKey(providerName: string, method: string): string {
    return `${providerName}\0${method}`;
  }

  private isCoolingDown(key: string): boolean {
    const state = this.rateLimitState.get(key);
    return state !== undefined && state.cooldownUntilMs > this.nowFn();
  }

  private isProviderCallable(providerName: string, methodClass: RpcMethodClass): boolean {
    if (this.isCoolingDown(providerName)) return false;
    const now = this.nowFn();
    const st = this.getBreaker(providerName, methodClass);
    if (st.openUntilMs <= now) {
      if (st.openUntilMs > 0 && !st.halfOpenProbing) {
        st.halfOpenProbing = true;
      }
      return true;
    }
    return false;
  }

  private recordRateLimit(key: string, retryAfterMs: number | undefined): void {
    if (this.isCoolingDown(key)) return;
    const prev = this.rateLimitState.get(key);
    const streak = (prev?.streak ?? 0) + 1;
    const cooldownMs =
      retryAfterMs !== undefined
        ? retryAfterMs
        : Math.min(15_000, 1_500 * 2 ** Math.min(4, streak - 1));
    this.rateLimitState.set(key, {
      cooldownUntilMs: this.nowFn() + cooldownMs,
      streak,
    });
  }

  private recordResult(providerName: string, methodClass: RpcMethodClass, ok: boolean): void {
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
      for (const mc of RPC_METHOD_CLASSES) {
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

  /** Returns configured providers compatible with `transport` (matching explicit transport or untagged). */
  getProvidersForTransport(transport?: ProviderTransport): readonly ProviderEntry[] {
    if (transport === undefined) return this.providers;
    return this.providers.filter(
      (p) => p.transport === undefined || p.transport === transport,
    );
  }

  private eligibleProviders(
    options: CallOptions,
    providers: readonly ProviderEntry[] = this.providers,
  ): ProviderEntry[] {
    return providers.filter((p) => {
      if (
        options.requireTransport !== undefined &&
        p.transport !== undefined &&
        p.transport !== options.requireTransport
      ) {
        return false;
      }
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

    const candidates = this.eligibleProviders(
      options,
      this.providers.filter((p) => !this.isCoolingDown(this.methodLimitKey(p.name, label))),
    );
    const errors: string[] = [];
    const timeoutMs = options.timeoutMs ?? this.timeouts[options.methodClass];
    let inconclusive: { readonly value: T; readonly providerName: string } | undefined;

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
        if (options.isInconclusive?.(value) === true) {
          this.recordResult(provider.name, options.methodClass, true);
          inconclusive ??= { value, providerName: provider.name };
          continue;
        }
        if (validate !== undefined && !validate(value)) {
          throw new Error(`Invalid RPC response from ${provider.name} for ${label}`);
        }
        this.rateLimitState.delete(provider.name);
        this.rateLimitState.delete(this.methodLimitKey(provider.name, label));
        this.recordResult(provider.name, options.methodClass, true);
        return { value, providerName: provider.name };
      } catch (err) {
        if (err instanceof RateLimitedError) {
          const limited = err.methodOnly
            ? this.methodLimitKey(provider.name, label)
            : provider.name;
          this.recordRateLimit(limited, err.retryAfterMs);
        }
        this.recordResult(provider.name, options.methodClass, false);
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      } finally {
        clearTimeout(timer);
      }
    }

    if (inconclusive !== undefined) return inconclusive;
    throw new AllProvidersFailedError(this.network, label, errors);
  }

  /**
   * Holds a long-lived stream open, moving to the next provider when one drops. Only providers
   * configured with this `transport` are used, because an unsuitable one may never answer.
   * Resolves when a provider ends the stream or the caller aborts. After a provider ended one, the
   * next stream starts at the provider behind it.
   */
  async stream(
    transport: ProviderTransport,
    signal: AbortSignal,
    open: (provider: ProviderEntry) => Promise<void>,
  ): Promise<void> {
    const providers = this.providers.filter((provider) => provider.transport === transport);
    if (providers.length === 0) {
      throw new Error(`No ${transport} provider is configured for ${this.network}`);
    }
    const isAborted = (): boolean => signal.aborted;
    const first = this.firstForStream % providers.length;
    const errors: string[] = [];
    for (const provider of [...providers.slice(first), ...providers.slice(0, first)]) {
      if (isAborted()) return;
      try {
        await open(provider);
        if (!isAborted()) this.firstForStream = providers.indexOf(provider) + 1;
        return;
      } catch (err) {
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (!isAborted()) {
      throw new AllProvidersFailedError(this.network, `${transport} stream`, errors);
    }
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
      { requireTransport: 'json-rpc', ...options },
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
          throw rateLimitedResponse(provider.name, response);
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
    validate?: (results: readonly JsonRpcBatchItemResult<T>[]) => boolean,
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
      { requireTransport: 'json-rpc', ...options, rateLimitCost: calls.length },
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
          throw rateLimitedResponse(provider.name, response);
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
      validate,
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
        throw rateLimitedResponse(provider.name, response);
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
