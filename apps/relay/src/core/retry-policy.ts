export const DEFAULT_MAX_ATTEMPTS = 20;
export const DEFAULT_HTTP_TIMEOUT_MS = 5_000;
export const DEFAULT_VERIFY_TIMEOUT_MS = 4_000;

/** Evaluated before `attempts` goes up, so the first attempt counts as 0. */
export const RETRY_BACKOFF_SQL = `CASE (attempts - attempts_before_resend)
  WHEN 0 THEN interval '10 seconds'
  WHEN 1 THEN interval '30 seconds'
  WHEN 2 THEN interval '2 minutes'
  WHEN 3 THEN interval '5 minutes'
  ELSE interval '30 minutes'
END`;
