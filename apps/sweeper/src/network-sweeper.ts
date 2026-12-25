import { repeat, type StructuredLogger } from '@app/domain';
import type { SweepEconomics } from './economics.js';
import type { CanSign, SweepExecutor } from './executors/contract.js';
import type { SweepLease } from './sweep-lease.js';
import type { SweepStore } from './sweep-store.js';

const RENEW_LEASE_EVERY_MS = 10_000;
const LONGEST_WAIT_MS = 5 * 60 * 1000;

export interface NetworkSweeperOptions {
  readonly network: string;
  readonly store: SweepStore;
  readonly economics: SweepEconomics;
  readonly lease: SweepLease;
  readonly executor: SweepExecutor;
  readonly anchors: readonly Buffer[];
  readonly pollMs: number;
  readonly logger: StructuredLogger;
}

export class NetworkSweeper {
  private readonly stopping = new AbortController();
  private running: Promise<unknown> = Promise.resolve();

  constructor(private readonly options: NetworkSweeperOptions) {}

  /** Does not wait for the first pass, which can take longer than the process may take to start. */
  start(): void {
    this.running = Promise.all([this.runPasses(), this.keepLease()]);
  }

  /** The lease goes back only after the running pass, so that nobody else signs next to it. */
  async stop(): Promise<void> {
    this.stopping.abort();
    await this.running;
    await this.options.lease.release();
  }

  async runPassOnce(): Promise<void> {
    const { store, economics, lease, executor, anchors } = this.options;
    if (!(await lease.renew())) return;
    const limit = await executor.trackInFlight(this.canSign);
    if (limit === 0 || !this.canSign()) return;
    const thresholds = await economics.readThresholds();
    const balances = await store.listDue({ thresholds, anchors, limit });
    if (balances.length > 0) await executor.sweep(balances, this.canSign);
  }

  private readonly canSign: CanSign = () =>
    !this.stopping.signal.aborted && this.options.lease.isHeld;

  private runPasses(): Promise<void> {
    const { network, pollMs, logger } = this.options;
    return repeat(() => this.runPassOnce(), {
      everyMs: pollMs,
      longestWaitMs: LONGEST_WAIT_MS,
      signal: this.stopping.signal,
      onError: (error) => {
        logger.warn('sweep_pass_failed', { network, error });
      },
    });
  }

  /** A pass can take longer than the lease lasts. */
  private keepLease(): Promise<void> {
    const { network, lease, logger } = this.options;
    return repeat(() => lease.renew(), {
      everyMs: RENEW_LEASE_EVERY_MS,
      longestWaitMs: RENEW_LEASE_EVERY_MS,
      signal: this.stopping.signal,
      onError: (error) => {
        logger.warn('sweep_lease_not_renewed', { network, error });
      },
    });
  }
}
