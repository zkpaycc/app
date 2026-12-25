import { vi } from 'vitest';

interface Patience {
  /** Enough for a busy machine. A check that passes ends the wait at once. */
  readonly timeout?: number;
  readonly interval?: number;
}

export function eventually<T>(
  check: () => T | Promise<T>,
  { timeout = 10_000, interval = 20 }: Patience = {},
): Promise<T> {
  return vi.waitFor(check, { timeout, interval });
}
