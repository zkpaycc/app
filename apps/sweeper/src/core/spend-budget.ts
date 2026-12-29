import { AsyncMutex, cannotPay } from './error-policy.js';

const DEFAULT_CACHE_TTL_MS = 1_000;

export interface BudgetReservation {
  /** The database now counts the amount among the fee caps in flight. */
  persisted(): void;
  abort(): void;
}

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
          // `initialSpendable` is from before the gate and can miss what was stored since.
          // Copied before the read, as one stored during it may be missing from both.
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

  invalidate(): void {
    this.cached = null;
  }
}
