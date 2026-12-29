import { z } from 'zod';

const toBoolean = (value: unknown): unknown =>
  value === 'true' ? true : value === 'false' ? false : value;

const DEFAULT_LIMIT = 25;

export const limitMeta = {
  description: 'How many entries to return at most, from 1 to 100.',
  example: DEFAULT_LIMIT,
} as const;

export const pageLimit = z.coerce
  .number()
  .int()
  .min(1)
  .max(100)
  .default(DEFAULT_LIMIT)
  .meta(limitMeta);

export const cursorMeta = {
  description: 'The `next_cursor` of the page before the one you want.',
} as const;

export const livemode = z.preprocess(toBoolean, z.boolean()).optional().meta({
  description:
    '`true` for mainnets only, `false` for testnets only. An API key only reads its own mode and fails with `forbidden` for the other one.',
  example: false,
});

export const time = z.iso
  .datetime({ offset: true, error: 'must be a time such as "2027-01-31T12:00:00Z"' })
  .meta({ pattern: undefined })
  .transform((text) => new Date(text));
