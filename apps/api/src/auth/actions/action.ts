import type { OwnerScope } from '@app/db';
import { ApiDomainError } from '@app/domain';
import type { z } from 'zod';
import { parseInput } from '../../common/input.js';
import type { ApiRuntimeService } from '../../runtime/api-runtime.service.js';

export type ActionParams = Readonly<Record<string, unknown>>;

export interface ActionDescription {
  readonly title: string;
  readonly lines: readonly string[];
  /** The route has to ask for exactly the same. */
  readonly params: ActionParams;
}

export interface OwnerAction {
  /** Refuses what the route would refuse. */
  describe(
    params: unknown,
    scope: OwnerScope,
    runtime: ApiRuntimeService,
  ): Promise<ActionDescription>;
}

const PARAMS = 'params';

export function ownerAction<Schema extends z.ZodType>(
  schema: Schema,
  describe: (
    params: z.output<Schema>,
    scope: OwnerScope,
    runtime: ApiRuntimeService,
  ) => ActionDescription | Promise<ActionDescription>,
): OwnerAction {
  return {
    describe: async (params, scope, runtime) => {
      const checked = parseInput(schema, params, PARAMS);
      try {
        return await describe(checked, scope, runtime);
      } catch (error) {
        throw nameInsideParams(error);
      }
    },
  };
}

/** The checks are shared with the routes, where the same field is not inside `params`. */
function nameInsideParams(error: unknown): unknown {
  if (!(error instanceof ApiDomainError) || error.param === undefined) return error;
  const { status, code, message, param, details, retryAfterSeconds } = error;
  return new ApiDomainError(status, code, message, {
    param: `${PARAMS}.${param}`,
    ...(details === undefined ? {} : { details }),
    ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
  });
}
