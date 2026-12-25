import { z } from 'zod';

const toBoolean = (value: unknown): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

export const DEFAULT_LIMIT = 25;

export const pageLimit = z.coerce
  .number()
  .int()
  .min(1)
  .max(100)
  .default(DEFAULT_LIMIT)
  .meta({ description: 'How many to send at most' });

export const cursorMeta = {
  description: 'The `next_cursor` of the answer before, to go on after it',
} as const;

export const livemode = z.preprocess(toBoolean, z.boolean()).optional().meta({
  description:
    '`true` for mainnets only, `false` for testnets only. An API key always reads only its own kind',
});

/** In the document `format` says it, so the long pattern stays out. */
export const time = z.iso
  .datetime({ offset: true, error: 'must be a time such as "2027-01-31T12:00:00Z"' })
  .meta({ pattern: undefined, example: '2027-01-31T12:00:00Z' })
  .transform((text) => new Date(text));
