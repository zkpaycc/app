import { JsonRpcBatches } from './json-rpc-batches.js';
import { callJsonRpc, type BatchAnswers, type JsonRpcBatchCall } from './json-rpc.js';
import {
  Provider,
  type ProviderCall,
  type ProviderContext,
  type RpcMethodClass,
} from './provider.js';
import type { ProviderEntry, ProviderTransport } from './rpc-config.js';
import {
  AllProvidersFailedError,
  ReadOnlyProviderError,
  isDeterministicRefusal,
} from './rpc-errors.js';

const MOST_CALLS_IN_A_BATCH = 24;
/** Below this, the order of the configuration counts for more than speed. */
const FAST_ENOUGH_MS = 1_000;

const WRITE_METHODS = new Set([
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

export interface RpcProviderPoolOptions extends ProviderContext {
  readonly providers: readonly ProviderEntry[];
}

interface ProviderChoice {
  readonly methodClass: RpcMethodClass;
  readonly requireTransport?: ProviderTransport;
  readonly isSuitable?: (provider: ProviderEntry) => boolean;
}

export interface CallOptions<T = unknown> extends ProviderChoice {
  readonly rateLimitCost?: number;
  readonly isInconclusive?: (value: T) => boolean;
  readonly best?: (values: readonly [T, ...T[]]) => T;
}

export class RpcProviderPool {
  readonly network: string;
  readonly providers: readonly ProviderEntry[];
  private readonly members: readonly Provider[];
  private readonly batches = new JsonRpcBatches();
  private firstForStream = 0;

  constructor({ providers, ...context }: RpcProviderPoolOptions) {
    if (providers.length === 0) {
      throw new Error(`RpcProviderPool for ${context.network} requires at least one provider`);
    }
    this.network = context.network;
    this.providers = providers;
    this.members = providers.map((provider) => new Provider(provider, context));
  }

  getMaxBatchSize(): number {
    const sizes = this.providers.map(({ capabilities }) => capabilities.maxBatchSize ?? Infinity);
    return Math.min(MOST_CALLS_IN_A_BATCH, ...sizes);
  }

  getProvidersForTransport(transport: ProviderTransport): readonly ProviderEntry[] {
    return this.members
      .filter((member) => !member.isOnOtherNetwork && canSpeak(member.entry, transport))
      .map(({ entry }) => entry);
  }

  async read<T>(method: string, options: CallOptions<T>, call: ProviderCall<T>): Promise<T> {
    assertReads(method);
    const { methodClass, rateLimitCost } = options;
    const { isInconclusive = () => false, best = ([first]) => first } = options;
    const errors: string[] = [];
    const inconclusive: T[] = [];
    for (const member of this.inOrder(method, options)) {
      try {
        const value = await member.ask(method, methodClass, call, rateLimitCost);
        if (!isInconclusive(value)) return value;
        inconclusive.push(value);
      } catch (error) {
        if (isDeterministicRefusal(error)) throw error;
        errors.push(describeFailure(member, error));
      }
    }
    if (hasValues(inconclusive)) return best(inconclusive);
    throw new AllProvidersFailedError(this.network, method, errors);
  }

  async readAll<T>(method: string, options: CallOptions, call: ProviderCall<T>): Promise<T[]> {
    assertReads(method);
    const values: T[] = [];
    const errors: string[] = [];
    const askMember = async (member: Provider): Promise<void> => {
      try {
        values.push(await member.ask(method, options.methodClass, call, options.rateLimitCost));
      } catch (error) {
        errors.push(describeFailure(member, error));
      }
    };
    await Promise.all([...this.inOrder(method, options)].map(askMember));
    if (values.length === 0) throw new AllProvidersFailedError(this.network, method, errors);
    return values;
  }

  async jsonRpc<Raw, T = Raw>(
    method: string,
    params: readonly unknown[],
    options: CallOptions<T>,
    parse?: (answer: Raw) => T,
  ): Promise<T> {
    return this.read<T>(
      method,
      { requireTransport: 'json-rpc', ...options },
      async (provider, signal) => {
        const answer = await callJsonRpc<Raw & T>(provider, method, params, signal);
        return parse === undefined ? answer : parse(answer);
      },
    );
  }

  async jsonRpcBatch<Results extends readonly unknown[], T>(
    calls: readonly JsonRpcBatchCall[],
    options: CallOptions<T>,
    parse: (answers: BatchAnswers<Results>) => T,
  ): Promise<T> {
    const methods = calls.map(({ method }) => method);
    methods.forEach(assertReads);
    return this.read<T>(
      `batch(${[...new Set(methods)].join(',')})`,
      { requireTransport: 'json-rpc', ...options, rateLimitCost: calls.length },
      async (provider, signal) =>
        parse((await this.batches.ask(provider, calls, signal)) as BatchAnswers<Results>),
    );
  }

  canStream(transport: ProviderTransport): boolean {
    return this.providers.some((provider) => provider.transport === transport);
  }

  /** Only asks providers that name this `transport`, because another one may never answer. */
  async stream(
    transport: ProviderTransport,
    signal: AbortSignal,
    open: (provider: ProviderEntry) => Promise<void>,
  ): Promise<void> {
    const members = this.members.filter(({ entry }) => entry.transport === transport);
    if (members.length === 0) {
      throw new Error(`No ${transport} provider is configured for ${this.network}`);
    }
    const isAborted = (): boolean => signal.aborted;
    const first = this.firstForStream % members.length;
    const errors: string[] = [];
    for (const member of [...members.slice(first), ...members.slice(0, first)]) {
      if (isAborted()) return;
      try {
        await member.openStream(open);
        if (!isAborted()) this.firstForStream = members.indexOf(member) + 1;
        return;
      } catch (error) {
        errors.push(describeFailure(member, error));
      }
    }
    if (!isAborted()) {
      throw new AllProvidersFailedError(this.network, `${transport} stream`, errors);
    }
  }

  /** Picks each one only when its turn comes, as waits and limits change while others are asked. */
  private *inOrder(
    method: string,
    { methodClass, requireTransport, isSuitable = () => true }: ProviderChoice,
  ): Generator<Provider> {
    let left = this.members.filter(
      ({ entry }) => canSpeak(entry, requireTransport) && isSuitable(entry),
    );
    const rank = (member: Provider): number =>
      Math.max(FAST_ENOUGH_MS, member.expectedMs(methodClass));
    for (;;) {
      const [next] = left
        .filter((member) => member.isAvailable(method, methodClass))
        .sort((a, b) => rank(a) - rank(b));
      if (next === undefined) return;
      left = left.filter((member) => member !== next);
      yield next;
    }
  }
}

function hasValues<T>(values: readonly T[]): values is readonly [T, ...T[]] {
  return values.length > 0;
}

function assertReads(method: string): void {
  if (WRITE_METHODS.has(method)) throw new ReadOnlyProviderError(method);
}

function canSpeak({ transport }: ProviderEntry, required: ProviderTransport | undefined): boolean {
  return required === undefined || transport === undefined || transport === required;
}

function describeFailure({ entry }: Provider, error: unknown): string {
  return `${entry.name}: ${error instanceof Error ? error.message : String(error)}`;
}
