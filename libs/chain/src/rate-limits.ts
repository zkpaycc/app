import { setTimeout as sleep } from 'node:timers/promises';

const FIRST_COOLDOWN_MS = 1_500;
const LONGEST_COOLDOWN_MS = 15_000;

/** Spreads our own calls, so that a provider gets no more of them a second than it allows. */
export class Pace {
  private nextTurnAt = -Infinity;

  constructor(private readonly callsPerSecond = Infinity) {}

  get waitMs(): number {
    return Math.max(0, this.nextTurnAt - performance.now());
  }

  async takeTurn(calls = 1): Promise<void> {
    const { waitMs } = this;
    this.nextTurnAt = performance.now() + waitMs + (calls * 1_000) / this.callsPerSecond;
    if (waitMs > 0) await sleep(waitMs);
  }
}

/** The time a provider is left alone after it said that we ask too much. */
export class Cooldown {
  private until = -Infinity;
  private limitsInARow = 0;

  get isOver(): boolean {
    return performance.now() >= this.until;
  }

  /** Calls that were limited at the same time count as one limit. */
  start(retryAfterMs?: number): void {
    if (!this.isOver) return;
    const backoffMs = Math.min(LONGEST_COOLDOWN_MS, FIRST_COOLDOWN_MS * 2 ** this.limitsInARow);
    this.until = performance.now() + (retryAfterMs ?? backoffMs);
    this.limitsInARow += 1;
  }

  /** An answer to a call from before the limit does not lift it. */
  recordAnswer(): void {
    if (this.isOver) this.limitsInARow = 0;
  }
}
