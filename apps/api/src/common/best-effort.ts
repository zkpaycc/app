import { createLogger, withTimeLimit } from '@app/domain';

const BEST_EFFORT_TIMEOUT_MS = 2_000;

const logger = createLogger('api');

/** Await it before the response goes out: Cloud Run takes the CPU away once a request ends. */
export async function bestEffort(
  task: string,
  work: () => Promise<unknown>,
  timeoutMs = BEST_EFFORT_TIMEOUT_MS,
): Promise<void> {
  try {
    await withTimeLimit(timeoutMs, work);
  } catch (error) {
    logger.warn('best_effort_failed', { task, error });
  }
}
