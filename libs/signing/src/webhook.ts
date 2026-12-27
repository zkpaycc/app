import { EVENT_ID } from '@app/domain';
import { hashTypedData, hexToBytes, keccak256, type Hex } from 'viem';
import { SigningPolicyError } from './policy-error.js';

/** Keccak-256 hash of raw webhook body bytes for EIP-712 signing. */
export function hashWebhookBody(body: Uint8Array): Hex {
  return keccak256(body);
}

const WEBHOOK_BODY_HASH_RE = /^0x[0-9a-fA-F]{64}$/;
const WEBHOOK_SIGN_CLOCK_SKEW_SECONDS = 60;

const WEBHOOK_DOMAIN = Object.freeze({
  name: 'zkpay-webhook',
  version: '1',
} as const);

const WEBHOOK_TYPES = Object.freeze({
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
  if (!EVENT_ID.test(id)) {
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
