import { setTimeout as wait } from 'node:timers/promises';

export interface RepeatOptions {
  /** From the start of one run to the start of the next. */
  readonly everyMs: number;
  /** The wait after a failure doubles with each failure in a row, up to this. */
  readonly longestWaitMs: number;
  readonly signal: AbortSignal;
  readonly onError: (error: unknown, failuresInARow: number) => void;
}

export async function repeat(run: () => Promise<unknown>, options: RepeatOptions): Promise<void> {
  const { everyMs, longestWaitMs, signal, onError } = options;
  let failures = 0;
  while (!signal.aborted) {
    const startedAt = performance.now();
    try {
      await run();
      failures = 0;
    } catch (error) {
      failures += 1;
      onError(error, failures);
    }
    const waitMs =
      failures === 0
        ? Math.max(0, startedAt + everyMs - performance.now())
        : Math.min(everyMs * 2 ** failures, longestWaitMs);
    await wait(waitMs, undefined, { signal }).catch(() => {});
  }
}
