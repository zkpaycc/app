import { hashTypedData, hexToBytes, type Hex } from 'viem';
import { SigningPolicyError } from './policy-error.js';

const WEBHOOK_EVENT_ID_RE = /^evt_[0-9A-HJKMNP-TV-Z]{26}$/;
const WEBHOOK_BODY_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const WEBHOOK_SIGN_CLOCK_SKEW_SECONDS = 60;

export const WEBHOOK_DOMAIN = Object.freeze({
  name: 'zkpay-webhook',
  version: '1',
} as const);

export const WEBHOOK_TYPES = Object.freeze({
  Webhook: [
    { name: 'id', type: 'string' },
    { name: 'timestamp', type: 'uint64' },
    { name: 'bodyHash', type: 'bytes32' },
  ],
} as const);

export interface WebhookSignFields {
  readonly id: string;
  readonly timestamp: bigint;
  readonly bodyHash: Hex;
}

/** Takes the fields, never a digest, so that a webhook key can sign nothing but webhooks. */
export function computeWebhookDigest(fields: WebhookSignFields): Uint8Array {
  const { id, timestamp, bodyHash } = fields;
  if (!WEBHOOK_EVENT_ID_RE.test(id)) {
    throw new SigningPolicyError('invalid_event_id', `Event id "${id}" is malformed`);
  }
  if (!WEBHOOK_BODY_HASH_RE.test(bodyHash)) {
    throw new SigningPolicyError('invalid_body_hash', 'bodyHash must be 0x + 64 hex chars');
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(Number(timestamp) - nowSeconds) > WEBHOOK_SIGN_CLOCK_SKEW_SECONDS) {
    throw new SigningPolicyError(
      'webhook_timestamp_skew',
      `Webhook timestamp ${timestamp.toString(10)} is more than ${String(WEBHOOK_SIGN_CLOCK_SKEW_SECONDS)}s from clock`,
    );
  }
  return hexToBytes(
    hashTypedData({
      domain: WEBHOOK_DOMAIN,
      types: WEBHOOK_TYPES,
      primaryType: 'Webhook',
      message: { id, timestamp, bodyHash },
    }),
  );
}
