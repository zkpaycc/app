import { createHash } from 'node:crypto';
import { API_ERROR_CODES, ApiDomainError, canonicalizeJcs, formatUtcSeconds } from '@app/domain';
import type { Redis } from 'ioredis';
import type { ZkpayRequest } from '../common/http.types.js';
import { parseInput } from '../common/input.js';
import { failClosed } from '../common/refusals.js';
import { idempotencyKey, type PaymentRequest } from '../schemas/create-payment.js';
import type { PaymentWarning } from './warnings.js';

export interface IdempotencyRecord {
  readonly id: string;
  readonly warnings: readonly PaymentWarning[];
}

export interface IdempotencyKey {
  /** The payment with this id might not be stored yet. */
  read(): Promise<IdempotencyRecord | null>;
  claim(id: string, warnings?: readonly PaymentWarning[]): Promise<boolean>;
  release(id: string): Promise<void>;
}

type KeyedRequest = Pick<ZkpayRequest, 'auth' | 'clientIpHash' | 'header'>;

interface Claim {
  readonly request: string;
  readonly id: string;
  readonly warnings?: readonly PaymentWarning[];
}

const KEPT_SECONDS = 86_400;

const RELEASE_IF_OWNER = `
  local raw = redis.call('GET', KEYS[1])
  if not raw then return 0 end
  local ok, decoded = pcall(cjson.decode, raw)
  if ok and decoded.request == ARGV[1] and decoded.id == ARGV[2] then
    return redis.call('DEL', KEYS[1])
  end
  return 0`;

const WITHOUT_KEY: IdempotencyKey = {
  read: () => Promise.resolve(null),
  claim: () => Promise.resolve(true),
  release: () => Promise.resolve(),
};

function normalizeForHash(value: unknown): unknown {
  if (value instanceof Date) return formatUtcSeconds(value);
  if (Array.isArray(value)) return value.map(normalizeForHash);
  if (typeof value === 'object' && value !== null) {
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (entry !== undefined) out[key] = normalizeForHash(entry);
    }
    return out;
  }
  return value;
}

export function idempotencyKeyOf(
  req: KeyedRequest,
  normalizedBody: PaymentRequest,
  redis: Redis,
): IdempotencyKey {
  const header = req.header('idempotency-key');
  if (header === undefined) return WITHOUT_KEY;

  const key = parseInput(idempotencyKey, header, 'Idempotency-Key');
  const name = `zkpay:idem:payment:${ownerOf(req)}:${key}`;
  const request = createHash('sha256')
    .update(canonicalizeJcs(normalizeForHash(normalizedBody)))
    .digest('hex');
  return {
    read: async () => {
      const text = await failClosed(() => redis.get(name));
      if (text === null) return null;
      const claimed = JSON.parse(text) as Claim;
      if (claimed.request === request) {
        return { id: claimed.id, warnings: claimed.warnings ?? [] };
      }
      throw new ApiDomainError(
        409,
        API_ERROR_CODES.idempotencyConflict,
        'This Idempotency-Key was used with another request. Send a new key with a new request.',
      );
    },
    claim: async (id, warnings = []) => {
      const claim = JSON.stringify({
        request,
        id,
        ...(warnings.length === 0 ? {} : { warnings }),
      } satisfies Claim);
      const before = await failClosed(() => redis.set(name, claim, 'EX', KEPT_SECONDS, 'NX', 'GET'));
      if (before === null) return true;
      const existing = JSON.parse(before) as Claim;
      return existing.request === request && existing.id === id;
    },
    release: async (id) => {
      await redis.eval(RELEASE_IF_OWNER, 1, name, request, id).catch(() => undefined);
    },
  };
}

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
