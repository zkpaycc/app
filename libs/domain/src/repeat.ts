import { setTimeout as wait } from 'node:timers/promises';

export interface RepeatOptions {
  /** From the start of one run to the start of the next. */
  readonly everyMs: number;
  /** The wait after a failure doubles with each failure in a row, up to this. */
  readonly longestWaitMs: number;
  readonly signal: AbortSignal;
  readonly onError: (error: unknown, failuresInARow: number) => void;
  readonly wakeUp?: WakeUp;
}

export interface WakeUpOptions {
  /** However often it is called, this much time passes from one run to the next. */
  readonly pauseMs: number;
  /** Of the time that calls may keep it running. After a long run, the next one comes later. */
  readonly longestShare?: number;
}

/** Has a repeated run come early, or once more when one is under way. */
export class WakeUp {
  private calls = new AbortController();

  constructor(private readonly options: WakeUpOptions) {}

  pauseAfter(runMs: number): number {
    const { pauseMs, longestShare = 1 } = this.options;
    return Math.max(pauseMs, runMs / longestShare);
  }

  call(): void {
    this.calls.abort();
  }

  listen(): AbortSignal {
    this.calls = new AbortController();
    return this.calls.signal;
  }
}

export async function repeat(run: () => Promise<unknown>, options: RepeatOptions): Promise<void> {
  const { everyMs, longestWaitMs, signal, onError, wakeUp } = options;
  let failures = 0;
  while (!signal.aborted) {
    const startedAt = performance.now();
    const called = wakeUp?.listen();
    try {
      await run();
      failures = 0;
    } catch (error) {
      failures += 1;
      onError(error, failures);
      await sleep(Math.min(everyMs * 2 ** failures, longestWaitMs), signal);
      continue;
    }
    if (wakeUp !== undefined) {
      const pauseMs = wakeUp.pauseAfter(performance.now() - startedAt);
      await sleepUntil(startedAt + Math.min(pauseMs, everyMs), signal);
    }
    const signals = called === undefined ? [signal] : [signal, called];
    await sleepUntil(startedAt + everyMs, AbortSignal.any(signals));
  }
}

function sleepUntil(time: number, signal: AbortSignal): Promise<void> {
  return sleep(Math.max(0, time - performance.now()), signal);
}

async function sleep(ms: number, signal: AbortSignal): Promise<void> {
  await wait(ms, undefined, { signal }).catch(() => {});
}
