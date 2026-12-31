import { PAYMENT_KINDS } from '@app/domain';
import { MAX_ID_TEXT_LENGTH } from '@zkpay/core';
import { z } from 'zod';
import {
  CHECKOUT,
  DESTINATION_WALLET,
  PAYMENT,
  PAYMENT_OWNER,
  WEBHOOK_ENDPOINT,
} from '../openapi/examples.dto.js';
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
      'A payment id you created yourself, for example with the SDK. It already holds `network`, `asset`, `amount`, `destination` and `quote_expiry`, so send it without them.',
    example: PAYMENT.id,
  }),
  network: optional(z.string().min(1)).meta({
    description:
      'The network to pay on: a lower-case name, or a CAIP-2 id such as `eip155:84532`. Required without `id`.',
    example: 'base-sepolia',
  }),
  asset: optional(z.string().min(1)).meta({
    description:
      'The asset to pay with: a symbol in upper or lower case, or a CAIP-19 id. Required without `id`.',
    example: 'USDC',
  }),
  amount: optional(z.string(AMOUNT_RULE).regex(/^[1-9][0-9]*$/, AMOUNT_RULE)).meta({
    description:
      'The amount in the smallest unit of `asset`, as digits. 10 USDC is `10000000` on Base, where it has 6 decimals, and `10000000000000000000` on BNB Smart Chain, where it has 18. Leave it out to let the payer choose the amount.',
    example: PAYMENT.amount,
  }),
  destination: optional(z.string().trim().min(1)).meta({
    description:
      'The address of your wallet, which the money is forwarded to. Required when you send neither a token nor `id`. With an API key or a sign-in, leave it out: your account always uses its active destination from the dashboard, and sending `destination` fails with `409 destination_managed_by_account`.',
    example: DESTINATION_WALLET,
  }),
  quote_expiry: optional(utcSeconds).meta({
    description:
      'When the price stops being valid, in UTC and whole seconds, at least 60 seconds from now. Leave it out if the price does not expire.',
    example: '2027-01-31T12:00:00Z',
    pattern: undefined,
  }),
  deposit_address: optional(z.string().min(1)).meta({
    description:
      'Only with `id`: the payment address that your own code derived from it. If zkpay derives another one, the request fails with `deposit_mismatch`.',
    example: PAYMENT.deposit_address,
  }),
  kind: optional(z.string().min(1)).meta({
    description:
      '`single` is a one-time payment and needs an amount. `per_customer` is a payment channel, which can be paid many times. The default is `single` with an amount and `per_customer` without one.',
    example: PAYMENT.kind,
    enum: [...PAYMENT_KINDS],
  }),
  metadata: optional(notes).meta({
    description:
      'Notes of your own, as text values: at most 50 entries and 4,096 bytes of JSON. Everyone who has the payment id can read them, including your customer, so leave out personal data.',
    example: PAYMENT.metadata,
  }),
  reference_id: optional(storableText.max(128)).meta({
    description:
      'Your own label for the payment, such as an order number, at most 128 characters. Only your account can see it. It is not stored if you send no token.',
    example: PAYMENT_OWNER.reference_id,
  }),
  redirect_url: optional(returnLink).meta({
    description:
      'Where the checkout page sends the payer after paying: an https link to your website, or `http://localhost` on a testnet. The default is `default_redirect_url` from your settings.',
    example: PAYMENT.redirect_url,
  }),
  cancel_url: optional(returnLink).meta({
    description:
      'Where the checkout page sends a payer who goes back without paying: an https link to your website, or `http://localhost` on a testnet. The default is `default_cancel_url` from your settings.',
    example: CHECKOUT.cancel_url,
  }),
  return_on: optional(z.enum(['detected', 'confirmed'])).meta({
    description:
      'When the checkout page lets the payer return to `redirect_url`: once the full amount is `detected` or once it is `confirmed`. The default follows `fast_return_mode` from your settings. For payment channels and without a token it is `confirmed`.',
    example: CHECKOUT.return_on,
  }),
  auto_redirect_seconds: optional(z.int().min(0).max(60)).meta({
    description:
      'How many seconds the checkout page then waits before it sends the payer to `redirect_url`, from 0 to 60. 0 turns the automatic redirect off. The default comes from your settings, and is 5 without a token.',
    example: CHECKOUT.auto_redirect_seconds,
  }),
  reuse_channel: optional(z.boolean()).meta({
    description:
      'Send `true` to get the payment channel you already have for the same `reference_id`, network, asset, destination, `amount` and `quote_expiry`, or a new one if there is none. An expiry that moves with every request therefore gives a new channel each time. You also get a new one after zkpay has moved to a new contract. It needs a token, a `reference_id` and the kind `per_customer`.',
    example: false,
  }),
  webhook_url: optional(z.string().trim().min(1).max(MAX_URL_LENGTH)).meta({
    description:
      'An https address for the events of this payment, or of a new payment channel. With an API key or a sign-in, it replaces your dashboard webhook endpoints for this payment only; leave it out to use your dashboard endpoints. zkpay sends it a test request first, which has to answer within 5 seconds.',
    example: WEBHOOK_ENDPOINT.url,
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
