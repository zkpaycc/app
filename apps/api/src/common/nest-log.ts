import type { StructuredLogger } from '@app/domain';
import type { LoggerService } from '@nestjs/common';

/** Leaves out what Nest tells about each route at every start. */
export function nestLogInto(logger: StructuredLogger): LoggerService {
  return {
    log: () => {},
    warn: (warning: unknown, ...about: readonly unknown[]) => {
      logger.warn('nest_warning', { warning, context: about.at(-1) });
    },
    error: (error: unknown, ...about: readonly unknown[]) => {
      logger.error('nest_error', { error, context: about.at(-1) });
    },
  };
}
