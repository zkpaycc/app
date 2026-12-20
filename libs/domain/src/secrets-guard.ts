import crypto from 'node:crypto';

/**
 * SHA-256 hex hashes of known example/placeholder/burned secrets that MUST NEVER be accepted
 * in `NODE_ENV=production` (`SEC-01`, `API-01`, `AUTH-02`).
 * Comparing by hash ensures no burned secret phrase ever appears in source code.
 */
export const KNOWN_BAD_SECRET_SHA256: ReadonlySet<string> = new Set([
  // Common placeholder secrets
  crypto.createHash('sha256').update('changeme').digest('hex'),
  crypto.createHash('sha256').update('secret').digest('hex'),
  crypto.createHash('sha256').update('development-secret').digest('hex'),
  crypto.createHash('sha256').update('local-dev-only-jwt-secret-not-for-production-use-64-bytes-000000').digest('hex'),
  // Foundry/Anvil public test mnemonic ("test test ... junk")
  '40b35118193d9c0994f15f8fd174e239e8c338f57b1b325c86531cc76a944a42',
  // Anvil #0 public test private key (with and without 0x)
  '971b6b64770926626a40b383882041f8f006a5c72e7113b89b2d307757f7f09a',
  '2f8a363f94f04632610c54d40bc816e118df4f1e6867e5f87c3b55f63c77a780',
]);

/** Computes the SHA-256 hex digest used by the `SEC-01` known-example secret guard. */
export function hashSecretForGuard(value: string): string {
  return crypto.createHash('sha256').update(value.trim(), 'utf8').digest('hex');
}

/**
 * Computes SHA-256 hex digest of a secret candidate and returns `true` if it matches the
 * known-example / burned-secret guard list (or an extra test-injected hash set).
 */
export function isKnownBadSecret(
  value: string,
  extraBadHashes?: ReadonlySet<string>,
): boolean {
  const digest = hashSecretForGuard(value);
  return KNOWN_BAD_SECRET_SHA256.has(digest) || (extraBadHashes?.has(digest) ?? false);
}

/**
 * Asserts a secret is non-empty, meets `minBytes`, and (in production) is not on the known-bad
 * hash list. Never includes the secret value in any thrown error message.
 */
export function assertSafeSecret(
  envName: string,
  value: string,
  opts: {
    readonly nodeEnv: string;
    readonly minBytes: number;
    readonly extraBadHashes?: ReadonlySet<string>;
  },
): void {
  const byteLen = Buffer.byteLength(value, 'utf8');
  if (byteLen < opts.minBytes) {
    throw new Error(
      `Config error: ${envName} must be at least ${String(opts.minBytes)} bytes`,
    );
  }
  if (opts.nodeEnv === 'production' && isKnownBadSecret(value, opts.extraBadHashes)) {
    throw new Error(
      `Config error: ${envName} matches a known example or burned secret and is refused in production (SEC-01)`,
    );
  }
}
