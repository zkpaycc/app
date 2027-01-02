import { z } from 'zod';
import { livemode, time } from './lists.js';

export const exportQuery = z.strictObject({
  created_from: time.optional().meta({
    description:
      'Only payments created at this time or later. It can be at most 366 days before `created_to`, which is also the default.',
    example: '2026-12-01T00:00:00Z',
  }),
  created_to: time.optional().meta({
    description: 'Only payments created before this time. The default is now.',
    example: '2027-01-01T00:00:00Z',
  }),
  livemode,
  format: z.enum(['csv', 'json']).default('csv').meta({
    description: 'The format of the file.',
    example: 'csv',
  }),
});
