import { vi } from 'vitest';

export function setTimeout(ms = 0): Promise<void> {
  vi.advanceTimersByTime(ms);
  return Promise.resolve();
}
