import { createHash } from 'node:crypto';
import { API_ERROR_CODES, ApiDomainError, canonicalizeJcs } from '@app/domain';
import type { Redis } from 'ioredis';
import type { ZkpayRequest } from '../common/http.types.js';
import { parseInput } from '../common/input.js';
import { failClosed } from '../common/refusals.js';
import { idempotencyKey } from '../schemas/create-payment.js';

/**
 * Remembers which payment an `Idempotency-Key` stands for, and no answer. A repeated request reads
 * that payment again, so nothing has to be locked, and a refused request leaves the key free.
 */
export interface IdempotencyKey {
  /** The id of its payment, which may not be stored yet. `null` for a key that is still free. */
  read(): Promise<string | null>;
  claim(id: string): Promise<boolean>;
}

type KeyedRequest = Pick<ZkpayRequest, 'auth' | 'clientIpHash' | 'body' | 'header'>;

interface Claim {
  readonly request: string;
  readonly id: string;
}

const KEPT_SECONDS = 86_400;

const WITHOUT_KEY: IdempotencyKey = {
  read: () => Promise.resolve(null),
  claim: () => Promise.resolve(true),
};

export function idempotencyKeyOf(req: KeyedRequest, redis: Redis): IdempotencyKey {
  const header = req.header('idempotency-key');
  if (header === undefined) return WITHOUT_KEY;

  const key = parseInput(idempotencyKey, header, 'Idempotency-Key');
  const name = `zkpay:idem:payment:${ownerOf(req)}:${key}`;
  const request = createHash('sha256').update(canonicalizeJcs(req.body)).digest('hex');
  return {
    read: async () => {
      const text = await failClosed(() => redis.get(name));
      if (text === null) return null;
      const claimed = JSON.parse(text) as Claim;
      if (claimed.request === request) return claimed.id;
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.idempotencyConflict,
        'This Idempotency-Key was used with another request. Send a new key with a new request.',
      );
    },
    claim: async (id) => {
      const claim = JSON.stringify({ request, id } satisfies Claim);
      const before = await failClosed(() => redis.set(name, claim, 'EX', KEPT_SECONDS, 'NX', 'GET'));
      return before === null || before === claim;
    },
  };
}

/** One merchant uses the same key for something else in test and in live mode. */
function ownerOf({ auth, clientIpHash }: KeyedRequest): string {
  switch (auth.kind) {
    case 'api_key':
      return `merchant:${auth.merchantId}:${auth.testMode ? 'test' : 'live'}`;
    case 'session':
      return `merchant:${String(auth.merchantId)}:dashboard`;
    case 'anonymous':
      return `ip:${clientIpHash.toString('hex')}`;
  }
}
