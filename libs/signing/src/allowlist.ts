import { keccak_256 } from '@noble/hashes/sha3.js';
import type { Hex } from 'viem';
import { SigningPolicyError } from './policy-error.js';

export { SigningPolicyError };

const TEXT_ENCODER = new TextEncoder();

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

const DOMAIN_TYPEHASH = keccak_256(
  TEXT_ENCODER.encode('EIP712Domain(string name,string version)'),
);

function concatBytes(...parts: readonly Uint8Array[]): Uint8Array {
  let len = 0;
  for (const p of parts) len += p.length;
  const out = new Uint8Array(len);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return out;
}

function encodeUint256Be(value: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let v = value;
  for (let i = 31; i >= 0; i -= 1) {
    out[i] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

const WEBHOOK_DOMAIN_SEPARATOR: Uint8Array = keccak_256(
  concatBytes(
    DOMAIN_TYPEHASH,
    keccak_256(TEXT_ENCODER.encode(WEBHOOK_DOMAIN.name)),
    keccak_256(TEXT_ENCODER.encode(WEBHOOK_DOMAIN.version)),
  ),
);

const WEBHOOK_TYPEHASH: Uint8Array = keccak_256(
  TEXT_ENCODER.encode('Webhook(string id,uint64 timestamp,bytes32 bodyHash)'),
);

export interface WebhookSignFields {
  readonly id: string;
  readonly timestamp: bigint;
  readonly bodyHash: Hex;
}

/**
 * Validates the 3 webhook fields and computes the domain-separated EIP-712 digest internally.
 * `@app/signing` NEVER accepts a raw 32-byte digest on the webhook path (`05-backend/webhooks.md`).
 */
export function computeValidatedWebhookDigest(
  fields: WebhookSignFields,
  nowSeconds = Math.floor(Date.now() / 1000),
): Uint8Array {
  if (!WEBHOOK_EVENT_ID_RE.test(fields.id)) {
    throw new SigningPolicyError('invalid_event_id', `Event id "${fields.id}" is malformed`);
  }
  if (!WEBHOOK_BODY_HASH_RE.test(fields.bodyHash)) {
    throw new SigningPolicyError('invalid_body_hash', 'bodyHash must be 0x + 64 hex chars');
  }
  const skew = Math.abs(Number(fields.timestamp) - nowSeconds);
  if (!Number.isFinite(skew) || skew > WEBHOOK_SIGN_CLOCK_SKEW_SECONDS) {
    throw new SigningPolicyError(
      'webhook_timestamp_skew',
      `Webhook timestamp ${fields.timestamp.toString(10)} is more than ${String(WEBHOOK_SIGN_CLOCK_SKEW_SECONDS)}s from clock`,
    );
  }

  const idHash = keccak_256(TEXT_ENCODER.encode(fields.id));
  const bodyHashBytes = Uint8Array.from(Buffer.from(fields.bodyHash.slice(2), 'hex'));
  const structHash = keccak_256(
    concatBytes(WEBHOOK_TYPEHASH, idHash, encodeUint256Be(fields.timestamp), bodyHashBytes),
  );
  return keccak_256(
    concatBytes(new Uint8Array([0x19, 0x01]), WEBHOOK_DOMAIN_SEPARATOR, structHash),
  );
}

/**
 * Validates an emergency evacuate native transfer (`SWP-03`, operator key leak playbook).
 * Refused whenever `evacuateTo` is unset.
 */
export function validateEvacuateRequest(input: {
  readonly to: string;
  readonly data: Uint8Array;
  readonly evacuateTo: string | undefined;
}): void {
  if (input.evacuateTo === undefined || input.evacuateTo.trim().length === 0) {
    throw new SigningPolicyError(
      'evacuate_disabled',
      'SIGNER_EVACUATE_TO is unset; evacuate transfers are refused',
    );
  }
  if (input.to.toLowerCase() !== input.evacuateTo.trim().toLowerCase()) {
    throw new SigningPolicyError(
      'evacuate_target_mismatch',
      'Evacuate destination does not match configured SIGNER_EVACUATE_TO',
    );
  }
  if (input.data.length !== 0) {
    throw new SigningPolicyError(
      'evacuate_nonempty_data',
      'Evacuate transfer must carry empty calldata',
    );
  }
}
