import { AsyncMutex, cannotPay } from './error-policy.js';

const DEFAULT_CACHE_TTL_MS = 1_000;

export interface BudgetReservation {
  /**
   * Call once `store.reserve()` has committed the transaction to Postgres (where `inFlightFeeCaps`
   * now accounts for it), leaving the optimistic deduction in `cachedAvailable`.
   */
  persisted(): void;
  /** Call if signing or persistence fails before reaching Postgres, refunding the reservation. */
  abort(): void;
}

/**
 * Lightweight per-wallet spendable native gas budget tracker.
 *
 * Keeps parallel expiry-chain workers (Solana / Sui) from overspending the operator wallet's
 * gas float while holding the critical section for microseconds only — never across network
 * RPC simulation, KMS signing, or transaction broadcast.
 *
 * Accounting invariant:
 * - `pendingPersist` tracks reservations between `reserve()` and `store.reserve()` commit.
 * - `readFreshSpendable()` returns `onChainBalance - dbInFlightFeeCaps`.
 * - Therefore `fresh - pendingPersist` is exact to the smallest unit with zero double-counting.
 */
export class SpendBudget {
  private readonly gate = new AsyncMutex();
  private cached: {
    readonly wallet: string;
    available: bigint;
    observedAtMs: number;
  } | null = null;
  private initialized = false;
  private pendingPersist = 0n;

  constructor(private readonly ttlMs = DEFAULT_CACHE_TTL_MS) {}

  async reserve(
    wallet: string,
    requiredNative: bigint,
    initialSpendable: bigint,
    readFreshSpendable?: () => Promise<bigint>,
  ): Promise<BudgetReservation> {
    return this.gate.run(async () => {
      const now = Date.now();
      const cacheHit =
        this.cached !== null &&
        this.cached.wallet === wallet &&
        now - this.cached.observedAtMs < this.ttlMs;

      let refreshed = false;
      if (!cacheHit) {
        if (this.initialized && readFreshSpendable !== undefined) {
          // Always re-read inside the gate after cold start/invalidation so a stale pre-gate
          // `initialSpendable` can never miss reservations that already persisted to Postgres.
          // Snapshot `pendingPersist` BEFORE awaiting so a concurrent `persisted()` during the
          // read can never double-credit funds (strictly conservative, zero overspend).
          const pendingBefore = this.pendingPersist;
          const fresh = (await readFreshSpendable()) - pendingBefore;
          this.cached = { wallet, available: fresh > 0n ? fresh : 0n, observedAtMs: Date.now() };
          refreshed = true;
        } else {
          const fresh = initialSpendable - this.pendingPersist;
          this.cached = { wallet, available: fresh > 0n ? fresh : 0n, observedAtMs: now };
        }
        this.initialized = true;
      }

      if (
        !refreshed &&
        this.cached !== null &&
        this.cached.available < requiredNative &&
        readFreshSpendable !== undefined
      ) {
        const pendingBefore = this.pendingPersist;
        const fresh = (await readFreshSpendable()) - pendingBefore;
        this.cached = { wallet, available: fresh > 0n ? fresh : 0n, observedAtMs: Date.now() };
      }

      if (this.cached === null || this.cached.available < requiredNative) {
        throw cannotPay(wallet);
      }

      this.cached.available -= requiredNative;
      this.pendingPersist += requiredNative;

      let settled = false;
      return {
        persisted: () => {
          if (settled) return;
          settled = true;
          this.pendingPersist =
            this.pendingPersist >= requiredNative ? this.pendingPersist - requiredNative : 0n;
        },
        abort: () => {
          if (settled) return;
          settled = true;
          this.pendingPersist =
            this.pendingPersist >= requiredNative ? this.pendingPersist - requiredNative : 0n;
          if (this.cached?.wallet === wallet) {
            this.cached.available += requiredNative;
          }
        },
      };
    });
  }

  /** Forces the next reservation to refresh from chain + Postgres. */
  invalidate(): void {
    this.cached = null;
  }
}
