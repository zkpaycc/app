const FIRST_RETRY_DELAY_MS = 2_000;
const DELAY_GROWTH = 3;
const MAX_RETRIES = 5;

interface Reread {
  /** Set in a gap: the blocks between this height and the added one are missing as well. */
  readonly lowest?: bigint | undefined;
  readonly failures: number;
  readonly dueAt: number;
}

/** The blocks to read again. One that keeps failing is given up after about four minutes. */
export class RereadQueue {
  private readonly rereads = new Map<bigint, Reread>();

  add(height: bigint, now: number, lowest?: bigint): void {
    if (!this.rereads.has(height)) this.rereads.set(height, { failures: 0, dueAt: now, lowest });
  }

  heights(): Iterable<bigint> {
    return this.rereads.keys();
  }

  due(now: number, limit: number): bigint[] {
    return [...this.rereads]
      .filter(([, { dueAt }]) => dueAt <= now)
      .slice(0, limit)
      .map(([height]) => height);
  }

  /** Returns the lowest height of the gap the block was in, if it was in one. */
  succeeded(height: bigint): bigint | undefined {
    const lowest = this.rereads.get(height)?.lowest;
    this.rereads.delete(height);
    return lowest;
  }

  /** Returns `false` when the block is given up. */
  failed(height: bigint, now: number): boolean {
    const reread = this.rereads.get(height);
    const failures = (reread?.failures ?? 0) + 1;
    this.rereads.delete(height);
    if (failures > MAX_RETRIES) return false;
    const delay = FIRST_RETRY_DELAY_MS * DELAY_GROWTH ** (failures - 1);
    this.rereads.set(height, { failures, dueAt: now + delay, lowest: reread?.lowest });
    return true;
  }
}
