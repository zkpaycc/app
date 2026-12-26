import { z } from 'zod';
import { livemode, time } from './lists.js';

export const exportQuery = z.strictObject({
  from: time.optional().meta({
    description:
      'Only payments created at this time or later. A file covers at most 366 days, and the last ones when you leave this out',
  }),
  to: time.optional().meta({ description: 'Only payments created before this time' }),
  livemode,
  format: z.enum(['csv', 'json']).default('csv'),
});
