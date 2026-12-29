import { PAYMENT_KINDS } from '@app/domain';
import { MAX_ID_TEXT_LENGTH } from '@zkpay/core';
import { z } from 'zod';
import { isLinkToWebsite } from './return-link.js';
import { storableText } from './text.js';

export interface PaymentTerms {
  readonly network: string;
  readonly asset: string;
  readonly amount: string | undefined;
  readonly destination: string | undefined;
  readonly quoteExpiry: Date | undefined;
}

export type PaymentSource =
  | { readonly id: string; readonly depositAddress: string | undefined }
  | { readonly terms: PaymentTerms };

export interface PaymentRequest {
  readonly source: PaymentSource;
  readonly kind: string | undefined;
  readonly metadata: Readonly<Record<string, string>> | undefined;
  readonly referenceId: string | undefined;
  readonly redirectUrl: string | undefined;
  readonly cancelUrl: string | undefined;
  readonly returnOn: 'detected' | 'confirmed' | undefined;
  readonly autoRedirectSeconds: number | undefined;
  readonly reuseChannel: boolean | undefined;
  readonly webhookUrl: string | undefined;
}

const MAX_URL_LENGTH = 2_048;
const MAX_NOTES = 50;
const MAX_NOTES_BYTES = 4_096;
const TERM_FIELDS = ['network', 'asset', 'amount', 'destination', 'quote_expiry'] as const;

const AMOUNT_RULE =
  'must be a string of digits in the asset\'s smallest unit, with no decimal point. 10 USDC on Base is "10000000", because USDC has 6 decimals there';
const UTC_RULE = 'must be a UTC time such as "2027-01-31T12:00:00Z"';
const LINK_RULE =
  'must be an https link to a website (or http://localhost on testnets), without a login or IP address';

const optional = <Schema extends z.ZodType>(schema: Schema) =>
  z.preprocess((value) => value ?? undefined, schema.optional()).optional();

const returnLink = z
  .string()
  .trim()
  .max(MAX_URL_LENGTH)
  .refine((value) => isLinkToWebsite(value, { allowLocalhost: true }), LINK_RULE);

const notes = z
  .record(storableText, storableText)
  .refine(
    (all) => Object.keys(all).length <= MAX_NOTES,
    `must have at most ${String(MAX_NOTES)} entries`,
  )
  .refine(
    (all) => Buffer.byteLength(JSON.stringify(all)) <= MAX_NOTES_BYTES,
    `must have at most ${String(MAX_NOTES_BYTES)} bytes as JSON`,
  );

const utcSeconds = z.iso
  .datetime({ precision: 0, error: UTC_RULE })
  .transform((text) => new Date(text))
  .refine((time) => time.getTime() > 0, UTC_RULE);

const fields = z.strictObject({
  id: optional(z.string().min(1).max(MAX_ID_TEXT_LENGTH)).meta({
    description:
      'An id you created yourself, as the SDK does. It already holds network, asset, amount, destination and quote_expiry, so send it without them',
  }),
  network: optional(z.string().min(1)).meta({
    description:
      'A network name in lower case, or the CAIP-2 id that payments return. Required without id',
    example: 'base-sepolia',
  }),
  asset: optional(z.string().min(1)).meta({
    description: 'A symbol in any case, or the CAIP-19 id that payments return. Required without id',
    example: 'USDC',
  }),
  amount: optional(z.string(AMOUNT_RULE).regex(/^[1-9][0-9]*$/, AMOUNT_RULE)).meta({
    description:
      "Digits in the asset's smallest unit, never converted. 10 USDC is 10000000 on Base (6 decimals) and 10000000000000000000 on BNB Smart Chain (18 decimals). Leave it out to accept any amount",
    example: '10000000',
  }),
  destination: optional(z.string().trim().min(1)).meta({
    description:
      'The wallet that receives the money. Required without id if you send no token. With an API key or a sign-in it has to be your active wallet for the network, and you can leave it out',
  }),
  quote_expiry: optional(utcSeconds).meta({
    description: 'When the price stops being valid, in UTC',
    example: '2027-01-31T12:00:00Z',
    pattern: undefined,
  }),
  deposit_address: optional(z.string().min(1)).meta({
    description:
      'Only with id: the payment address that your own code worked out for it. If ours is different, the payment is refused',
  }),
  kind: optional(z.string().min(1)).meta({
    description:
      '`single` is paid once and needs an amount. `per_customer` can be paid many times. Left out, it is `single` with an amount and `per_customer` without one',
    example: 'single',
    enum: [...PAYMENT_KINDS],
  }),
  metadata: optional(notes).meta({
    description:
      'Notes of your own, as text values. Everyone who has the payment id can read them, your customer included, so leave out personal data',
  }),
  reference_id: optional(storableText.max(128)).meta({
    description:
      'Your own label, such as an order number. Only you can see it, and it is kept only for payments that belong to an account',
  }),
  redirect_url: optional(returnLink).meta({
    description:
      'An https link to your website (or http://localhost on testnets). Once ready to return, the pay page links back to it',
    example: 'https://shop.example/thanks',
  }),
  cancel_url: optional(returnLink).meta({
    description:
      'An https link back to your cart or website shown before payment (or http://localhost on testnets)',
    example: 'https://shop.example/cart',
  }),
  return_on: optional(z.enum(['detected', 'confirmed'])).meta({
    description:
      'When checkout lets the payer return: `detected` enables Fast Return on seen, `confirmed` waits for network confirmation',
    example: 'confirmed',
  }),
  auto_redirect_seconds: optional(z.int().min(0).max(60)).meta({
    description:
      'Seconds before checkout navigates back to `redirect_url`. 0 disables automatic redirect',
    example: 5,
  }),
  reuse_channel: optional(z.boolean()).meta({
    description:
      'For authenticated `per_customer` channel requests with `reference_id`: return an existing matching channel for your active destination instead of creating a new one',
    example: true,
  }),
  webhook_url: optional(z.string().trim().min(1).max(MAX_URL_LENGTH)).meta({
    description:
      'Where the events of this payment go if you send no token. With an API key or a sign-in it is refused, because your account has webhook endpoints instead',
  }),
});

type Fields = z.output<typeof fields>;
type Refuse = (field: keyof Fields, message: string) => never;

export const createPaymentBody = fields
  .transform((body, context): PaymentRequest => {
    const refuse: Refuse = (field, message) => {
      context.addIssue({ code: 'custom', path: [field], message });
      return z.NEVER;
    };
    return {
      source: toSource(body, refuse),
      kind: body.kind,
      metadata: body.metadata,
      referenceId: body.reference_id,
      redirectUrl: body.redirect_url,
      cancelUrl: body.cancel_url,
      returnOn: body.return_on,
      autoRedirectSeconds: body.auto_redirect_seconds,
      reuseChannel: body.reuse_channel,
      webhookUrl: body.webhook_url,
    };
  })
  .meta({ id: 'RegisterPaymentRequestDto' });

export const idempotencyKey = z
  .string()
  .regex(/^[\x20-\x7e]{1,255}$/, 'must have 1 to 255 printable ASCII characters');

function toSource(body: Fields, refuse: Refuse): PaymentSource {
  const { id, network, asset, deposit_address: depositAddress } = body;
  if (id !== undefined) {
    const extra = TERM_FIELDS.find((field) => body[field] !== undefined);
    if (extra !== undefined) return refuse(extra, 'cannot go with id, which already has it');
    if (body.reuse_channel === true) {
      return refuse('reuse_channel', 'cannot go with id; send network, asset and reference_id');
    }
    return { id, depositAddress };
  }
  if (network === undefined) return refuse('network', 'is required, for example "base-sepolia"');
  if (asset === undefined) return refuse('asset', 'is required, for example "USDC"');
  if (depositAddress !== undefined) return refuse('deposit_address', 'goes only with id');
  const { amount, destination, quote_expiry: quoteExpiry } = body;
  return { terms: { network, asset, amount, destination, quoteExpiry } };
}
