import { SigningPolicyError } from './policy-error.js';

const READ_AGAIN_AFTER_MS = 60_000;

export interface DailyGasCapOptions {
  /** By network. One that is missing has no cap. */
  readonly caps: Readonly<Record<string, bigint>>;
  /** What the transactions that a wallet signed today can cost at most. */
  readonly readSpent: (network: string, wallet: string) => Promise<bigint>;
}

interface Count {
  spent: bigint;
}

/** Counts on from what it read last, because reading a busy day takes longer than signing. */
export class DailyGasCap {
  private readonly counts = new Map<
    string,
    { readonly count: Promise<Count>; readonly readAt: number }
  >();

  constructor(private readonly options: DailyGasCapOptions) {}

  async take(network: string, wallet: string, cost: bigint): Promise<void> {
    const cap = this.options.caps[network];
    if (cap === undefined) return;
    const count = await this.countOf(network, wallet);
    if (count.spent + cost > cap) {
      throw new SigningPolicyError(
        'daily_gas_cap_exceeded',
        `${wallet} spent ${count.spent.toString(10)} of ${cap.toString(10)} on ${network} today, and this can cost ${cost.toString(10)}`,
      );
    }
    count.spent += cost;
  }

  private countOf(network: string, wallet: string): Promise<Count> {
    const key = `${network} ${wallet}`;
    const known = this.counts.get(key);
    if (known !== undefined && Date.now() - known.readAt < READ_AGAIN_AFTER_MS) return known.count;
    const count = this.options.readSpent(network, wallet).then((spent) => ({ spent }));
    this.counts.set(key, { count, readAt: Date.now() });
    count.catch(() => this.counts.delete(key));
    return count;
  }
}
