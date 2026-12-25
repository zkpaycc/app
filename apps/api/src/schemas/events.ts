import { EVENT_ID, KNOWN_EVENT_TYPES } from '@app/domain';
import { z } from 'zod';
import { pageCursor } from '../common/page-cursor.js';
import { cursorMeta, livemode, pageLimit } from './lists.js';
import { uuid } from './text.js';

/** Names the last event by its id, as its `seq` would tell how many events all merchants have. */
export const eventCursor = pageCursor('events', z.string().regex(EVENT_ID));

export const listEventsQuery = z
  .strictObject({
    payment: z.string().optional().meta({ description: 'Only events of the payment with this id' }),
    endpoint: uuid.optional().meta({
      description: 'Only events that went to this webhook endpoint. Not together with `payment`',
    }),
    type: z.enum(KNOWN_EVENT_TYPES).optional(),
    livemode,
    limit: pageLimit.unwrap().default(50).meta({ description: 'How many to send at most' }),
    cursor: eventCursor.optional().meta(cursorMeta),
  })
  .refine(({ payment, endpoint }) => payment === undefined || endpoint === undefined, {
    path: ['endpoint'],
    error: 'does not go together with payment',
  });

export const resendEventBody = z
  .strictObject({
    endpoint_id: uuid.optional().meta({
      description:
        'The endpoint to send it to, also one that never got it. Without it, the event goes to every endpoint that it went to before',
    }),
  })
  .meta({ id: 'ResendEventRequestDto' });
