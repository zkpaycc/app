const DOWN_AFTER_MS = 60_000;
const FORGOTTEN_AFTER_MS = 5 * 60_000;

interface Silence {
  readonly since: number;
  readonly lastNoticedAt: number;
}

/** Tells who is down from who only fails for a moment, or because we ask too much at once. */
export class Outages {
  private readonly silences = new Map<string, Silence>();

  recordAnswer(name: string): void {
    this.silences.delete(name);
  }

  recordSilence(name: string): 'failed' | 'down' {
    const now = performance.now();
    const before = this.silences.get(name);
    const goesOn = before !== undefined && now - before.lastNoticedAt < FORGOTTEN_AFTER_MS;
    const since = goesOn ? before.since : now;
    this.silences.set(name, { since, lastNoticedAt: now });
    return now - since >= DOWN_AFTER_MS ? 'down' : 'failed';
  }
}
