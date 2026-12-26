import { createLogger, withTimeLimit } from '@app/domain';

const BEST_EFFORT_TIMEOUT_MS = 2_000;

const logger = createLogger('api');

/**
 * Finishes optional work before the response goes out, because Cloud Run takes the CPU away once a
 * request ends. A failure is logged and a hang is cut off, so neither can fail or hold the request.
 */
export async function bestEffort(
  task: string,
  work: () => Promise<unknown>,
  timeoutMs = BEST_EFFORT_TIMEOUT_MS,
): Promise<void> {
  try {
    await withTimeLimit(work(), timeoutMs);
  } catch (error) {
    logger.warn('best_effort_failed', { task, error });
  }
}
