import {
  PAYMENT_EXCEPTIONS,
  PAYMENT_KINDS,
  PAYMENT_RESOLUTIONS,
  PAYMENT_STATUSES,
} from '@app/domain';
import { z } from 'zod';
import { pageCursor, placeTime } from '../common/page-cursor.js';
import { cursorMeta, livemode, pageLimit, time } from './lists.js';
import { oneLine, storableText } from './text.js';

const DIGEST = /^\\x[0-9a-f]{64}$/;
export const paymentCursor = pageCursor(
  'payments',
  z.strictObject({ time: placeTime, key: z.string().regex(DIGEST) }),
);

export const networkName = z.string().meta({
  description: 'A network name in lower case, or a CAIP-2 id',
  example: 'base',
});

export const networkFilter = networkName.optional();

export const assetFilter = z.string().optional().meta({
  description: 'A symbol in any case, which means the asset on every network, or a CAIP-19 id',
  example: 'USDC',
});

export const listPaymentsQuery = z.strictObject({
  q: storableText.optional().meta({
    description:
      'Finds a payment by its whole id, digest, short code, deposit address or `reference_id`, or by the hash of a transaction that paid or forwarded it',
  }),
  status: z.enum(PAYMENT_STATUSES).optional(),
  exception: z
    .enum(['any', 'partial', ...PAYMENT_EXCEPTIONS])
    .optional()
    .meta({
      description:
        'Payments that need a decision from you, for one reason or for `any`. One that you gave a resolution is left out',
    }),
  network: networkFilter,
  asset: assetFilter,
  kind: z.enum(PAYMENT_KINDS).optional(),
  livemode,
  reference_id: storableText.optional(),
  created_from: time.optional().meta({ description: 'Only payments created at this time or later' }),
  created_to: time.optional().meta({ description: 'Only payments created before this time' }),
  limit: pageLimit,
  cursor: paymentCursor.optional().meta(cursorMeta),
});

export const decisionBody = z
  .strictObject({
    resolution: z.literal([...PAYMENT_RESOLUTIONS, null]).meta({
      type: ['string', 'null'],
      description: 'What you did, or `null` to take an earlier note back',
    }),
    refund_tx_hash: oneLine(128).nullish().meta({
      description: 'The transaction that paid the customer back. Only with `refunded`',
    }),
  })
  .refine(
    ({ resolution, refund_tx_hash: hash }) => hash == null || resolution === 'refunded',
    { path: ['refund_tx_hash'], error: 'goes only with the resolution "refunded"' },
  )
  .meta({ id: 'ResolutionRequestDto' });
