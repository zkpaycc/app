import type { TimerOptions } from 'node:timers';
import { vi } from 'vitest';

const timers = await vi.importActual<typeof import('node:timers/promises')>('node:timers/promises');

/** In milliseconds. */
export const waits: number[] = [];

/** Stands in for the timer of Node and takes a thousandth of the time. */
export function setTimeout<T>(ms = 0, value?: T, options?: TimerOptions): Promise<T> {
  waits.push(ms);
  return timers.setTimeout(ms / 1_000, value, options);
}
