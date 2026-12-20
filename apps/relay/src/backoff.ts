export const BASE_BACKOFF_MS = 30_000; // 30 s
export const MAX_BACKOFF_MS = 6 * 60 * 60 * 1000; // 6 h
export const DELIVERY_WINDOW_MS = 72 * 60 * 60 * 1000; // 72 h (3 days)

export const ENDPOINT_FAILING_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 h
export const ENDPOINT_DISABLED_THRESHOLD_MS = 7 * 24 * 60 * 60 * 1000; // 7 d

/**
 * Exact `WH-02` retry schedule:
 * `delay = min(30s * 2^(n-1), 6h) * jitter(0.8..1.2)` where `n >= 1` counts attempts made
 * since `window_started_at`. Gives up when `now + delay > window_started_at + 72h`.
 */
export function computeNextAttempt(params: {
  readonly attemptsInWindow: number;
  readonly windowStartedAt: Date;
  readonly now: Date;
  readonly randomFn?: () => number;
}): { readonly exhausted: true } | { readonly exhausted: false; readonly nextAttemptAt: Date; readonly delayMs: number } {
  const n = Math.max(1, params.attemptsInWindow);
  const expPow = Math.min(n - 1, 20);
  const rawDelay = Math.min(BASE_BACKOFF_MS * 2 ** expPow, MAX_BACKOFF_MS);
  const rand = params.randomFn ? params.randomFn() : Math.random();
  const jitter = 0.8 + Math.min(1, Math.max(0, rand)) * 0.4;
  const delayMs = Math.round(rawDelay * jitter);
  const nextMs = params.now.getTime() + delayMs;
  const windowDeadlineMs = params.windowStartedAt.getTime() + DELIVERY_WINDOW_MS;

  if (nextMs > windowDeadlineMs) {
    return { exhausted: true };
  }
  return {
    exhausted: false,
    nextAttemptAt: new Date(nextMs),
    delayMs,
  };
}
