import { isIP } from 'node:net';
import { JsonRpcBatches } from './json-rpc-batches.js';
import { callJsonRpc, type BatchAnswers, type JsonRpcBatchCall } from './json-rpc.js';
import { Outages } from './outages.js';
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

export interface EachCompanyOptions extends ProviderChoice {
  readonly rateLimitCost?: number;
  /** The name of a provider whose company is left out. */
  readonly besides?: string | undefined;
}

type BatchParser<Results extends readonly unknown[], T> = (
  answers: BatchAnswers<Results>,
  provider: ProviderEntry,
) => T;

export type CompanyAnswer<T> =
  | { readonly status: 'answered'; readonly value: T }
  /** `down` once it has not answered for a minute. */
  | { readonly status: 'failed' | 'down'; readonly reason: Error };

export class RpcProviderPool {
  readonly network: string;
  readonly providers: readonly ProviderEntry[];
  private readonly members: readonly Provider[];
  private readonly batches = new JsonRpcBatches();
  private readonly outages = new Outages();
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

  /**
   * Asks the next company only when the caller goes on. Nodes of one company can share a mistake, so
   * only one of them answers. The companies that do not answer come last, each with the reason.
   */
  async *readEach<T>(
    method: string,
    { besides, rateLimitCost, ...choice }: EachCompanyOptions,
    call: ProviderCall<T>,
  ): AsyncGenerator<CompanyAnswer<T>> {
    assertReads(method);
    const silent = new Map<string, Error>();
    for (const { entry } of this.listSuitable(choice)) {
      const company = companyOf(entry);
      silent.set(company, new Error(`${company} is not available right now`));
    }
    const heard = this.providers.find(({ name }) => name === besides);
    if (heard !== undefined) silent.delete(companyOf(heard));

    for (const member of this.inOrder(method, choice)) {
      const company = companyOf(member.entry);
      if (!silent.has(company)) continue;
      let value: T;
      try {
        value = await member.ask(method, choice.methodClass, call, rateLimitCost);
      } catch (error) {
        silent.set(company, new Error(describeFailure(member, error)));
        continue;
      }
      silent.delete(company);
      this.outages.recordAnswer(company);
      yield { status: 'answered', value };
    }
    for (const [company, reason] of silent) {
      yield { status: this.outages.recordSilence(company), reason };
    }
  }

  async jsonRpc<Raw, T = Raw>(
    method: string,
    params: readonly unknown[],
    options: CallOptions<T>,
    parse?: (answer: Raw, provider: ProviderEntry) => T,
  ): Promise<T> {
    return this.read<T>(
      method,
      { requireTransport: 'json-rpc', ...options },
      async (provider, signal) => {
        const answer = await callJsonRpc<Raw & T>(provider, method, params, signal);
        return parse === undefined ? answer : parse(answer, provider);
      },
    );
  }

  async jsonRpcBatch<Results extends readonly unknown[], T>(
    calls: readonly JsonRpcBatchCall[],
    options: CallOptions<T>,
    parse: BatchParser<Results, T>,
  ): Promise<T> {
    return this.read<T>(
      nameOf(calls),
      { requireTransport: 'json-rpc', ...options, rateLimitCost: calls.length },
      this.toBatchCall(calls, parse),
    );
  }

  jsonRpcBatchEach<Results extends readonly unknown[], T>(
    calls: readonly JsonRpcBatchCall[],
    options: EachCompanyOptions,
    parse: BatchParser<Results, T>,
  ): AsyncGenerator<CompanyAnswer<T>> {
    return this.readEach<T>(
      nameOf(calls),
      { requireTransport: 'json-rpc', ...options, rateLimitCost: calls.length },
      this.toBatchCall(calls, parse),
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

  private toBatchCall<Results extends readonly unknown[], T>(
    calls: readonly JsonRpcBatchCall[],
    parse: BatchParser<Results, T>,
  ): ProviderCall<T> {
    for (const { method } of calls) assertReads(method);
    return async (provider, signal) => {
      const answers = await this.batches.ask(provider, calls, signal);
      return parse(answers as BatchAnswers<Results>, provider);
    };
  }

  private listSuitable({ requireTransport, isSuitable = () => true }: ProviderChoice): Provider[] {
    return this.members.filter(
      ({ entry }) => canSpeak(entry, requireTransport) && isSuitable(entry),
    );
  }

  /** Picks each one only when its turn comes, as waits and limits change while others are asked. */
  private *inOrder(method: string, choice: ProviderChoice): Generator<Provider> {
    const { methodClass } = choice;
    const rank = (member: Provider): number =>
      Math.max(FAST_ENOUGH_MS, member.expectedMs(methodClass));
    let left = this.listSuitable(choice);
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

/**
 * By the domain, so `devnet.example.com` and `stream.example.com` belong together. An address names
 * nobody and counts as a company of its own.
 */
function companyOf({ url }: ProviderEntry): string {
  const { host, hostname } = new URL(url);
  const labels = hostname.split('.');
  return labels.length === 1 || isIP(hostname) !== 0 ? host : labels.slice(-2).join('.');
}

function hasValues<T>(values: readonly T[]): values is readonly [T, ...T[]] {
  return values.length > 0;
}

function nameOf(calls: readonly JsonRpcBatchCall[]): string {
  return `batch(${[...new Set(calls.map(({ method }) => method))].join(',')})`;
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
