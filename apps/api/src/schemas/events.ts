import { EVENT_ID, KNOWN_EVENT_TYPES } from '@app/domain';
import { z } from 'zod';
import { pageCursor } from '../common/page-cursor.js';
import { EVENT, PAYMENT, WEBHOOK_ENDPOINT } from '../openapi/examples.dto.js';
import { cursorMeta, limitMeta, livemode, pageLimit } from './lists.js';
import { uuid } from './text.js';

/** Not the `seq`, which would tell how many events all merchants have. */
export const eventCursor = pageCursor('events', z.string().regex(EVENT_ID));

export const listEventsQuery = z
  .strictObject({
    payment: z.string().optional().meta({
      description: 'Only events of the payment with this id.',
      example: PAYMENT.id,
    }),
    endpoint: uuid.optional().meta({
      description: 'Only events that went to the webhook endpoint with this id. You cannot send it together with `payment`.',
      example: WEBHOOK_ENDPOINT.id,
    }),
    type: z.enum(KNOWN_EVENT_TYPES).optional().meta({
      description: 'Only events of this type.',
      example: EVENT.type,
    }),
    livemode,
    limit: pageLimit.unwrap().default(50).meta(limitMeta),
    cursor: eventCursor.optional().meta({
      ...cursorMeta,
      example: z.encode(eventCursor, EVENT.id),
    }),
  })
  .refine(({ payment, endpoint }) => payment === undefined || endpoint === undefined, {
    path: ['endpoint'],
    error: 'does not go together with payment',
  });

export const resendEventBody = z
  .strictObject({
    endpoint_id: uuid.optional().meta({
      description:
        'The id of the endpoint to send the event to, which can be one that never got it. Without it, the event goes to every endpoint that it went to before, or to all of yours if there was none.',
      example: WEBHOOK_ENDPOINT.id,
    }),
  })
  .meta({ id: 'ResendEventRequestDto' });
