export class ReadOnlyProviderError extends Error {
  readonly method: string;

  constructor(method: string) {
    super(`MON-03 read-only provider pool refuses write/broadcast RPC method "${method}"`);
    this.name = 'ReadOnlyProviderError';
    this.method = method;
  }
}

export class HashDisagreementError extends Error {
  readonly network: string;
  readonly height: bigint;

  constructor(network: string, height: bigint, hashes: readonly string[]) {
    super(
      `Head quorum hash disagreement on ${network} at height ${height.toString(10)}: ${hashes.join(' vs ')}`,
    );
    this.name = 'HashDisagreementError';
    this.network = network;
    this.height = height;
  }
}

export class AllProvidersFailedError extends Error {
  readonly network: string;
  readonly method: string;
  readonly errors: readonly string[];

  constructor(network: string, method: string, errors: readonly string[]) {
    super(
      `All RPC providers failed for ${network} (${method}): ${errors.join('; ') || 'no healthy providers'}`,
    );
    this.name = 'AllProvidersFailedError';
    this.network = network;
    this.method = method;
    this.errors = errors;
  }
}

export interface RpcErrorObject {
  readonly code?: number;
  readonly message?: string;
}

/** A contract that is called failed the call. Every node answers the same, so no other one is asked. */
export class ContractCallError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'ContractCallError';
  }
}

const CONTRACT_FAILURES =
  /execution reverted|out of gas|gas required exceeds|invalid opcode|invalid jump|stack underflow|stack limit reached|write protection|EVM error/i;

export function isContractFailure({ code, message = '' }: RpcErrorObject): boolean {
  return code === 3 || CONTRACT_FAILURES.test(message);
}

export function isRateLimitRpcError(err: RpcErrorObject | undefined): boolean {
  if (err === undefined) return false;
  if (err.code === -32011 || err.code === -32005 || err.code === -32097 || err.code === 429) {
    return true;
  }
  const msg = err.message ?? '';
  return /rate.?limit|request limit|too many requests|throttle|compute units per second/i.test(msg);
}

interface RateLimitDetails {
  readonly retryAfterMs?: number | undefined;
  /** The provider said only the called method is used up. */
  readonly methodOnly?: boolean;
}

export class RateLimitedError extends Error {
  readonly providerName: string;
  readonly retryAfterMs: number | undefined;
  readonly methodOnly: boolean;

  constructor(providerName: string, detail: string, limit: RateLimitDetails = {}) {
    super(`Rate limited by ${providerName}: ${detail}`);
    this.name = 'RateLimitedError';
    this.providerName = providerName;
    this.retryAfterMs = limit.retryAfterMs;
    this.methodOnly = limit.methodOnly ?? false;
  }
}

export function rateLimitedResponse(providerName: string, { headers }: Response): RateLimitedError {
  const methodCallsLeft = headers.get('x-ratelimit-method-remaining');
  return new RateLimitedError(providerName, 'HTTP 429', {
    retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
    methodOnly: methodCallsLeft !== null && Number(methodCallsLeft) <= 0,
  });
}

export function parseRetryAfterMs(headerVal: string | null): number | undefined {
  if (headerVal === null || headerVal.trim().length === 0) return undefined;
  const trimmed = headerVal.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.min(30_000, Math.max(1_000, Math.ceil(seconds * 1_000)));
  }
  const dateMs = Date.parse(trimmed);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    if (delta > 0) {
      return Math.min(30_000, Math.max(1_000, delta));
    }
  }
  return undefined;
}
