const ANSWERS_WATCHED = 20;
const MOST_FAILURES = 10;
const PAUSE_MS = 30_000;

export class CircuitBreaker {
  private answers: boolean[] = [];
  private pausedUntil: number | undefined;
  private isProbing = false;

  get isPaused(): boolean {
    if (this.pausedUntil === undefined) return false;
    return this.isProbing || performance.now() < this.pausedUntil;
  }

  begin(): (succeeded: boolean) => void {
    if (this.pausedUntil === undefined) {
      return (succeeded) => {
        this.count(succeeded);
      };
    }
    this.isProbing = true;
    return (succeeded) => {
      this.endProbe(succeeded);
    };
  }

  /** The outcome of a call from before a pause does not change the pause. */
  private count(succeeded: boolean): void {
    if (this.pausedUntil !== undefined) return;
    this.answers = [...this.answers, succeeded].slice(-ANSWERS_WATCHED);
    const failures = this.answers.filter((answer) => !answer).length;
    if (failures >= MOST_FAILURES) this.pausedUntil = performance.now() + PAUSE_MS;
  }

  private endProbe(succeeded: boolean): void {
    this.isProbing = false;
    this.answers = [];
    this.pausedUntil = succeeded ? undefined : performance.now() + PAUSE_MS;
  }
}
