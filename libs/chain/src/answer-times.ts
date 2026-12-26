const FORGOTTEN_AFTER_MS = 60_000;
const WEIGHT_OF_THE_NEWEST = 0.2;

/** The average is forgotten after a minute, so that a slow provider gets another chance. */
export class AnswerTimes {
  private averageMs = 0;
  private measuredAt = -Infinity;

  get expectedMs(): number {
    return performance.now() - this.measuredAt < FORGOTTEN_AFTER_MS ? this.averageMs : 0;
  }

  record(ms: number): void {
    const average = this.expectedMs || ms;
    this.averageMs = average + (ms - average) * WEIGHT_OF_THE_NEWEST;
    this.measuredAt = performance.now();
  }
}
