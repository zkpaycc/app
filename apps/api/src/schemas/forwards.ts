import { z } from 'zod';
import { pageCursor, placeTime } from '../common/page-cursor.js';
import { DEFAULT_LIMIT, cursorMeta, livemode, pageLimit, time } from './lists.js';
import { assetFilter, networkFilter } from './payments.js';
import { storableText } from './text.js';

export const forwardCursor = pageCursor(
  'forwards',
  z.strictObject({
    time: placeTime,
    txHash: storableText,
    asset: storableText,
    destination: storableText,
  }),
);

const JSON_ONLY = 'goes only with JSON, because a CSV file does not come in pages';

export const listForwardsQuery = z
  .strictObject({
    network: networkFilter,
    asset: assetFilter,
    livemode,
    from: time.optional().meta({
      description:
        'Only forwards at this time or later. A CSV file covers at most 366 days, and the last ones when you leave this out',
    }),
    to: time.optional().meta({ description: 'Only forwards before this time' }),
    format: z.enum(['json', 'csv']).default('json').meta({
      description: 'JSON comes in pages. A CSV file has every forward of its days',
    }),
    limit: pageLimit.unwrap().optional().meta({
      default: DEFAULT_LIMIT,
      description: 'How many to send at most. Only with JSON',
    }),
    cursor: forwardCursor.optional().meta(cursorMeta),
  })
  .refine(({ format, limit }) => format === 'json' || limit === undefined, {
    path: ['limit'],
    error: JSON_ONLY,
  })
  .refine(({ format, cursor }) => format === 'json' || cursor === undefined, {
    path: ['cursor'],
    error: JSON_ONLY,
  });
