import {
  PAYMENT_EXCEPTIONS,
  PAYMENT_KINDS,
  PAYMENT_RESOLUTIONS,
  PAYMENT_STATUSES,
} from '@app/domain';
import { z } from 'zod';
import { pageCursor, placeTime } from '../common/page-cursor.js';
import { PAYMENT, PAYMENT_OWNER } from '../openapi/examples.dto.js';
import { cursorMeta, livemode, pageLimit, time } from './lists.js';
import { storableText } from './text.js';

const DIGEST = /^\\x[0-9a-f]{64}$/;
export const paymentCursor = pageCursor(
  'payments',
  z.strictObject({ time: placeTime, key: z.string().regex(DIGEST) }),
);

export const networkName = z.string().meta({
  description: 'The network of the transaction: a lower-case name, or a CAIP-2 id such as `eip155:8453`.',
  example: 'base-sepolia',
});

const networkFilter = networkName.optional().meta({
  description: 'Only payments on this network: a lower-case name, or a CAIP-2 id such as `eip155:8453`.',
});

const assetFilter = z.string().optional().meta({
  description: 'Only payments in this asset: a CAIP-19 id, or a symbol, which finds the asset on every network.',
  example: 'USDC',
});

export const listPaymentsQuery = z.strictObject({
  q: storableText.optional().meta({
    description:
      'Finds a payment by its whole `id`, `digest`, `ref`, `deposit_address` or `reference_id`, or by the hash of a transaction that paid or forwarded it.',
    example: PAYMENT.ref,
  }),
  status: z
    .enum(PAYMENT_STATUSES)
    .optional()
    .meta({ description: 'Only payments with this `status`.', example: PAYMENT.status }),
  exception: z
    .enum(['any', 'partial', ...PAYMENT_EXCEPTIONS])
    .optional()
    .meta({
      description:
        'Only payments that need your attention, for this reason or for `any` of them. Payments you closed by hand are left out.',
      example: 'any',
    }),
  network: networkFilter,
  asset: assetFilter,
  kind: z.enum(PAYMENT_KINDS).optional().meta({
    description: 'Only payments of this `kind`.',
    example: PAYMENT.kind,
  }),
  livemode,
  reference_id: storableText.optional().meta({
    description: 'Only payments with exactly this `reference_id`.',
    example: PAYMENT_OWNER.reference_id,
  }),
  created_from: time.optional().meta({
    description: 'Only payments created at this time or later.',
    example: '2026-12-01T00:00:00Z',
  }),
  created_to: time.optional().meta({
    description: 'Only payments created before this time.',
    example: '2027-01-01T00:00:00Z',
  }),
  limit: pageLimit,
  cursor: paymentCursor.optional().meta({
    ...cursorMeta,
    example: z.encode(paymentCursor, {
      time: `${String(Date.parse(PAYMENT.created_at))}000`,
      key: `\\x${PAYMENT.digest}`,
    }),
  }),
});

export const decisionBody = z
  .strictObject({
    resolution: z.literal([...PAYMENT_RESOLUTIONS, null]).meta({
      type: ['string', 'null'],
      description: 'How you closed the payment: `marked_paid` or `ignored`. `null` takes an earlier note back.',
      example: 'marked_paid',
    }),
  })
  .meta({ id: 'ResolutionRequestDto' });
