import { vi } from 'vitest';

/** Stands in for the timer of Node. Instead of waiting, it moves the faked clock on. */
export function setTimeout(ms = 0): Promise<void> {
  vi.advanceTimersByTime(ms);
  return Promise.resolve();
}
