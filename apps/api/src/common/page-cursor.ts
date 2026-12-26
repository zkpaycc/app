import { z } from 'zod';

export const NOT_OF_THIS_LIST = 'must be a next_cursor that this list gave you';

/** At most 16 digits, which every time in Postgres has until the year 2286. */
const MICROSECONDS = /^\d{1,16}$/;

export const placeTime = z.string().regex(MICROSECONDS);

/** For a list that goes by time, where the key orders the rows of one time. */
export const placeInTime = (key: z.ZodType<string, string>) =>
  z.strictObject({ time: placeTime, key });

export function pageCursor<Place>(list: string, place: z.ZodType<Place, Place>) {
  const envelope = z.strictObject({ list: z.literal(list), after: place });
  return z.codec(z.string(), place, {
    decode: (text, context) => {
      const { success, data } = envelope.safeParse(readJson(text));
      if (success) return data.after;
      context.issues.push({ code: 'custom', input: text, message: NOT_OF_THIS_LIST });
      return z.NEVER;
    },
    encode: (after) => Buffer.from(JSON.stringify({ list, after })).toString('base64url'),
  });
}

function readJson(text: string): unknown {
  try {
    return JSON.parse(Buffer.from(text, 'base64url').toString());
  } catch {
    return undefined;
  }
}
