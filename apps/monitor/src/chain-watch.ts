import type { RpcProviderPool } from '@app/chain';
import { createLogger, type StructuredLogger } from '@app/domain';
import type { RegistryClient } from '@zkpay/registry';
import { probeEvmChainCapabilities, type ChainWatchProbeReport } from './families/evm-probe.js';
import { getMonitorFamily } from './families/index.js';

export { probeEvmChainCapabilities, type ChainWatchProbeReport };

export const DEFAULT_CHAIN_WATCH_INTERVAL_MS = 24 * 60 * 60 * 1_000;

export interface ChainWatchTarget {
  readonly network: string;
  readonly family: string;
  readonly pool: RpcProviderPool;
}

export interface ChainWatchRunnerOptions {
  readonly targets: readonly ChainWatchTarget[];
  readonly registry: RegistryClient;
  readonly logger?: StructuredLogger;
  readonly intervalMs?: number;
}

export class ChainWatchRunner {
  private readonly targets: readonly ChainWatchTarget[];
  private readonly registry: RegistryClient;
  private readonly logger: StructuredLogger;
  private readonly intervalMs: number;
  private timer: ReturnType<typeof setInterval> | undefined;
  private running = false;

  constructor(options: ChainWatchRunnerOptions) {
    this.targets = options.targets;
    this.registry = options.registry;
    this.logger = options.logger ?? createLogger('chain-watch');
    this.intervalMs = options.intervalMs ?? DEFAULT_CHAIN_WATCH_INTERVAL_MS;
  }

  async runOnce(): Promise<ChainWatchProbeReport[]> {
    const reports: ChainWatchProbeReport[] = [];
    for (const target of this.targets) {
      const factory = getMonitorFamily(target.family);
      if (factory?.probeCapabilities === undefined) continue;
      try {
        const report = await factory.probeCapabilities({
          network: target.network,
          pool: target.pool,
          registry: this.registry,
        });
        reports.push(report);
        if (!report.ok) {
          this.logger.error('chain_watch_mismatch', {
            network: report.network,
            family: report.family,
            discrepancies: report.discrepancies,
            observed: report.observed,
            expected: report.expected,
          });
        } else {
          this.logger.info('chain_watch_ok', {
            network: report.network,
            family: report.family,
            observed: report.observed,
          });
        }
      } catch (err) {
        this.logger.warn('chain_watch_probe_error', {
          network: target.network,
          family: target.family,
          error: err,
        });
      }
    }
    return reports;
  }

  start(): void {
    if (this.running || this.targets.length === 0) return;
    this.running = true;
    void this.runOnce();
    this.timer = setInterval(() => {
      void this.runOnce();
    }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    this.running = false;
    if (this.timer !== undefined) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
