import { z } from 'zod';

const BREAKS_OR_TURNS_A_LINE = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\p{Bidi_Control}]/u;

/** Text that a wallet shows before its owner signs, so it must not add a line or change its order. */
export const oneLine = (maxLength: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(maxLength)
    .refine(
      (text) => !BREAKS_OR_TURNS_A_LINE.test(text),
      'must be one line, without control characters',
    );

/** Postgres stores neither a NUL character nor half of a surrogate pair. */
export const storableText = z
  .string()
  .refine(
    (text) => text.isWellFormed() && !text.includes('\0'),
    'must be valid Unicode without NUL characters',
  );

/** In the document `format` says it, so the long pattern stays out. */
export const uuid = z.uuid('must be a uuid').meta({ pattern: undefined });
