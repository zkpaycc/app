import type { LastingWarning } from './lasting-warning.js';

export interface HeadPatience {
  /** Longer than any launch network leaves this head where it is. */
  readonly standstillMs: number;
  readonly warnAfterMs: number;
}

/** Tells a chain whose head stands still from a node that fell behind. */
export class HeadProgress {
  private highest = -1n;
  private sinceMs = 0;

  constructor(
    private readonly warning: LastingWarning,
    private readonly patience: HeadPatience,
  ) {}

  /** A node with a lower head than this may be behind, so another one should be asked. */
  get expected(): bigint {
    const standsStill = Date.now() - this.sinceMs >= this.patience.standstillMs;
    return standsStill ? this.highest + 1n : this.highest;
  }

  get highestSeen(): bigint {
    return this.highest;
  }

  record(network: string, height: bigint): void {
    if (height > this.highest) {
      this.highest = height;
      this.sinceMs = Date.now();
      this.warning.clear();
    } else if (Date.now() - this.sinceMs >= this.patience.warnAfterMs) {
      this.warning.report({ network, block: height.toString(10) });
    }
  }
}
