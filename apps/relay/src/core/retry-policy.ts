/**
 * Stability-first webhook retry & timeout policy:
 * - Attempt 1: immediate
 * - Attempts 2..5 (4 exponential retries): ~10s, ~30s, ~2m, ~5m (±20% jitter)
 * - Attempts 6..20 (15 steady retries): ~30m each (±20% jitter)
 * - After attempt 20 fails: give up permanently (`status = 'failed'`).
 * - Degraded (`status = 'failing'`) endpoints still get 1 immediate attempt with 0 retries,
 *   and automatically heal back to `'active'` as soon as any attempt returns 2xx.
 */
export const DEFAULT_MAX_ATTEMPTS = 20;
export const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 4_000;

/**
 * Postgres interval expression evaluated BEFORE `attempts` is incremented in `takeDelivery`:
 * `attempts - attempts_before_resend` is 0 on attempt 1, 1 on attempt 2, ..., 4+ on attempt 5+.
 */
export const RETRY_BACKOFF_SQL = `CASE (attempts - attempts_before_resend)
  WHEN 0 THEN interval '10 seconds'
  WHEN 1 THEN interval '30 seconds'
  WHEN 2 THEN interval '2 minutes'
  WHEN 3 THEN interval '5 minutes'
  ELSE interval '30 minutes'
END`;
