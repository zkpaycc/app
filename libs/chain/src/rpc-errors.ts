const SHORTEST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 30_000;

export class ReadOnlyProviderError extends Error {
  override readonly name = 'ReadOnlyProviderError';

  constructor(method: string) {
    super(`The provider pool only reads, so it does not send "${method}"`);
  }
}

export class AllProvidersFailedError extends Error {
  override readonly name = 'AllProvidersFailedError';

  constructor(network: string, method: string, errors: readonly string[]) {
    const reasons = errors.join('; ') || 'none is available right now';
    super(`All RPC providers failed for ${network} (${method}): ${reasons}`);
  }
}

export interface RpcErrorObject {
  readonly code: number | undefined;
  readonly message: string;
}

export class NodeRefusedError extends Error {
  override readonly name: string = 'NodeRefusedError';
}

/** Every node gives the same answer, so no other one is asked. */
export class ContractCallError extends NodeRefusedError {
  override readonly name = 'ContractCallError';
}

export class UnsupportedTransactionVersionError extends NodeRefusedError {
  override readonly name = 'UnsupportedTransactionVersionError';
}

export function isDeterministicRefusal(error: unknown): boolean {
  return (
    error instanceof ContractCallError || error instanceof UnsupportedTransactionVersionError
  );
}

interface RateLimitDetails {
  readonly retryAfterMs?: number | undefined;
  readonly methodOnly?: boolean;
}

export class RateLimitedError extends Error {
  override readonly name = 'RateLimitedError';
  readonly retryAfterMs: number | undefined;
  readonly methodOnly: boolean;

  constructor(
    providerName: string,
    detail: string,
    { retryAfterMs, methodOnly = false }: RateLimitDetails = {},
  ) {
    super(`Rate limited by ${providerName}: ${detail}`);
    this.retryAfterMs = retryAfterMs;
    this.methodOnly = methodOnly;
  }
}

const CONTRACT_FAILURES =
  /execution reverted|out of gas|gas required exceeds|invalid opcode|invalid jump|stack underflow|stack limit reached|write protection|EVM error/i;

const RATE_LIMITS =
  /rate.?limit|request limit|limit exceeded|too many requests|throttl|request rate|compute units per second/i;

const UNSUPPORTED_TRANSACTION_VERSION_CODE = -32015;
const UNSUPPORTED_TRANSACTION_VERSION = /transaction version.*not supported/i;

/** In this order: an internal error, a node behind the others, and one without old transactions. */
const ERRORS_OF_THE_NODE: readonly unknown[] = [-32603, -32005, -32011];

export function isContractFailure({ code, message }: RpcErrorObject): boolean {
  return code === 3 || CONTRACT_FAILURES.test(message);
}

function isUnsupportedTransactionVersion({ code, message }: RpcErrorObject): boolean {
  return (
    code === UNSUPPORTED_TRANSACTION_VERSION_CODE && UNSUPPORTED_TRANSACTION_VERSION.test(message)
  );
}

/** The text decides, as Solana nodes use the codes of some rate limits for other errors. */
export function isRateLimit(error: RpcErrorObject): boolean {
  if (isContractFailure(error)) return false;
  return error.code === 429 || RATE_LIMITS.test(error.message);
}

export function toError(error: RpcErrorObject): Error {
  if (isContractFailure(error)) return new ContractCallError(error.message);
  const text = describeError(error);
  if (isUnsupportedTransactionVersion(error)) return new UnsupportedTransactionVersionError(text);
  return ERRORS_OF_THE_NODE.includes(error.code) ? new Error(text) : new NodeRefusedError(text);
}

export function describeError({ code, message }: RpcErrorObject): string {
  return `RPC error ${String(code ?? '')}: ${message}`;
}

export function rateLimitedResponse(providerName: string, { headers }: Response): RateLimitedError {
  const methodCallsLeft = headers.get('x-ratelimit-method-remaining');
  return new RateLimitedError(providerName, 'HTTP 429', {
    retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
    methodOnly: methodCallsLeft !== null && Number(methodCallsLeft) <= 0,
  });
}

export function parseRetryAfterMs(header: string | null): number | undefined {
  const text = header?.trim() ?? '';
  const seconds = Number(text);
  const ms = Number.isNaN(seconds) ? Date.parse(text) - Date.now() : seconds * 1_000;
  return ms > 0 ? Math.min(LONGEST_WAIT_MS, Math.max(SHORTEST_WAIT_MS, ms)) : undefined;
}
