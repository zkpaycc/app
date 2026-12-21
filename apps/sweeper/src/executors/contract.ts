import type { SweepCandidate } from '../selector.js';

export interface BroadcastTrackOutcome {
  readonly included: number;
  readonly bumped: number;
}

export interface SweepExecutionOutcome {
  readonly sweptCount: number;
}

/**
 * Uniform per-family sweep executor contract consumed by `SweeperNetworkWorker`.
 * Core worker logic (single-writer lease, polling loop, candidate selection, backoff) is 100%
 * shared across all chains and families; each family implements only its chain-native execution.
 */
export interface FamilySweepExecutor {
  readonly family: string;
  readonly network: string;
  /** Reconciles previously broadcast sweep transactions and bumps/drops stuck ones. */
  trackBroadcastTransactions(): Promise<BroadcastTrackOutcome>;
  /** Evaluates economics & executes sweeps for confirmed unsettled candidates. */
  executeCandidates(candidates: readonly SweepCandidate[]): Promise<SweepExecutionOutcome>;
  /** Optional lifecycle hook (e.g. Solana ATA prefund listener) started with the network worker. */
  start?(): Promise<void>;
  /** Optional lifecycle hook stopped cleanly during worker shutdown. */
  stop?(): Promise<void>;
}
