const ANSWERS_WATCHED = 20;
const MOST_FAILURES = 10;
const PAUSE_MS = 30_000;

/** Pauses calls when 10 of the last 20 failed. Afterwards one at a time finds out if they work again. */
export class CircuitBreaker {
  private answers: boolean[] = [];
  private pausedUntil: number | undefined;
  private isProbing = false;

  get isPaused(): boolean {
    if (this.pausedUntil === undefined) return false;
    return this.isProbing || performance.now() < this.pausedUntil;
  }

  /** Has to be called before each call, and `record` after it. */
  begin(): void {
    this.isProbing = this.pausedUntil !== undefined;
  }

  record(succeeded: boolean): void {
    if (this.isProbing) {
      this.isProbing = false;
      this.answers = [];
      this.pausedUntil = succeeded ? undefined : performance.now() + PAUSE_MS;
      return;
    }
    this.answers = [...this.answers, succeeded].slice(-ANSWERS_WATCHED);
    const failures = this.answers.filter((answer) => !answer).length;
    if (failures >= MOST_FAILURES) this.pausedUntil = performance.now() + PAUSE_MS;
  }
}
