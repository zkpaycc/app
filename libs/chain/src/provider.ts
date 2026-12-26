import { withTimeLimit, type StructuredLogger } from '@app/domain';
import { AnswerTimes } from './answer-times.js';
import { CircuitBreaker } from './circuit-breaker.js';
import { Cooldown, Pace } from './rate-limits.js';
import type { ProviderEntry } from './rpc-config.js';
import { ContractCallError, RateLimitedError } from './rpc-errors.js';

export type RpcMethodClass =
  | 'head'
  | 'block'
  | 'fullBlock'
  | 'finality'
  | 'transaction'
  | 'trace'
  | 'simulation';

const TIMEOUT_MS: Readonly<Record<RpcMethodClass, number>> = {
  head: 2_000,
  block: 10_000,
  fullBlock: 10_000,
  finality: 5_000,
  transaction: 10_000,
  trace: 10_000,
  simulation: 5_000,
};

export type ProviderCall<T> = (provider: ProviderEntry, signal: AbortSignal) => Promise<T>;

export interface ProviderContext {
  readonly network: string;
  /** Asked before the first call to a provider, which is left out for good when it says yes. */
  readonly servesOtherNetwork?: ProviderCall<boolean>;
  /**
   * For a caller that is waited for itself: the time for one provider, our own wait for its turn
   * included. Every kind of call has a limit without it.
   */
  readonly answerWithinMs?: number;
  readonly logger?: StructuredLogger;
}

interface Health {
  readonly breaker: CircuitBreaker;
  readonly answerTimes: AnswerTimes;
}

export class Provider {
  isOnOtherNetwork = false;
  private isOnOurNetwork = false;
  private readonly pace: Pace;
  private readonly cooldown = new Cooldown();
  private readonly networkCheckCooldown = new Cooldown();
  private readonly methodCooldowns = new Map<string, Cooldown>();
  private readonly healths = new Map<RpcMethodClass, Health>();

  constructor(
    readonly entry: ProviderEntry,
    private readonly context: ProviderContext,
  ) {
    this.pace = new Pace(entry.capabilities.rateLimitRps);
  }

  isAvailable(method: string, methodClass: RpcMethodClass): boolean {
    return (
      !this.isOnOtherNetwork &&
      this.cooldown.isOver &&
      this.cooldownOf(method).isOver &&
      (this.isOnOurNetwork || this.networkCheckCooldown.isOver) &&
      !this.healthOf(methodClass).breaker.isPaused &&
      this.pace.waitMs <= this.longestWaitMs
    );
  }

  /** How long a call would take from now on, the wait for its turn included. */
  expectedMs(methodClass: RpcMethodClass): number {
    return this.pace.waitMs + this.healthOf(methodClass).answerTimes.expectedMs;
  }

  async ask<T>(
    method: string,
    methodClass: RpcMethodClass,
    call: ProviderCall<T>,
    cost?: number,
  ): Promise<T> {
    const recordHealth = this.beginCall(methodClass);
    const limitMs = this.limitMsOf(methodClass, this.pace.waitMs);
    await this.pace.takeTurn(cost);
    const startedAt = performance.now();
    try {
      const value = await withTimeLimit(limitMs, async (signal) => {
        await this.assertOnOurNetwork(signal);
        return this.heedLimits(this.cooldownOf(method), () => call(this.entry, signal));
      });
      recordHealth(true);
      return value;
    } catch (error) {
      // How a simulation ends is up to the code that it runs, not to the provider.
      const isHealthy =
        methodClass === 'simulation' ||
        error instanceof ContractCallError ||
        error instanceof RateLimitedError;
      recordHealth(isHealthy);
      throw error;
    } finally {
      this.healthOf(methodClass).answerTimes.record(performance.now() - startedAt);
    }
  }

  async openStream(open: (provider: ProviderEntry) => Promise<void>): Promise<void> {
    await withTimeLimit(this.limitMsOf('head'), (signal) => this.assertOnOurNetwork(signal));
    await open(this.entry);
  }

  /** Leaves the provider at least half of the time that a caller gives. */
  private get longestWaitMs(): number {
    return (this.context.answerWithinMs ?? Infinity) / 2;
  }

  private limitMsOf(methodClass: RpcMethodClass, waitMs = 0): number {
    const { answerWithinMs = Infinity } = this.context;
    return Math.min(TIMEOUT_MS[methodClass], answerWithinMs - waitMs);
  }

  private async assertOnOurNetwork(signal: AbortSignal): Promise<void> {
    if (this.isOnOurNetwork) return;
    const { network, servesOtherNetwork, logger } = this.context;
    const servesOther = await this.heedLimits(
      this.networkCheckCooldown,
      async () => servesOtherNetwork?.(this.entry, signal),
    );
    if (servesOther) {
      if (!this.isOnOtherNetwork) {
        logger?.error('rpc_provider_on_other_network', { network, provider: this.entry.name });
      }
      this.isOnOtherNetwork = true;
      throw new Error(`It does not serve ${network}`);
    }
    this.isOnOurNetwork = true;
  }

  private async heedLimits<T>(methodCooldown: Cooldown, call: () => Promise<T>): Promise<T> {
    try {
      const value = await call();
      this.cooldown.recordAnswer();
      methodCooldown.recordAnswer();
      return value;
    } catch (error) {
      if (error instanceof RateLimitedError) {
        const cooldown = error.methodOnly ? methodCooldown : this.cooldown;
        cooldown.start(error.retryAfterMs);
      }
      throw error;
    }
  }

  /** Returns what takes the outcome of the call. */
  private beginCall(methodClass: RpcMethodClass): (isHealthy: boolean) => void {
    const { breaker } = this.healthOf(methodClass);
    const record = breaker.begin();
    return (isHealthy) => {
      const wasPaused = breaker.isPaused;
      record(isHealthy);
      if (breaker.isPaused === wasPaused) return;
      const fields = { network: this.context.network, provider: this.entry.name, methodClass };
      if (breaker.isPaused) this.context.logger?.warn('rpc_provider_paused', fields);
      else this.context.logger?.info('rpc_provider_resumed', fields);
    };
  }

  private healthOf(methodClass: RpcMethodClass): Health {
    let health = this.healths.get(methodClass);
    if (health === undefined) {
      health = { breaker: new CircuitBreaker(), answerTimes: new AnswerTimes() };
      this.healths.set(methodClass, health);
    }
    return health;
  }

  private cooldownOf(method: string): Cooldown {
    let cooldown = this.methodCooldowns.get(method);
    if (cooldown === undefined) {
      cooldown = new Cooldown();
      this.methodCooldowns.set(method, cooldown);
    }
    return cooldown;
  }
}
