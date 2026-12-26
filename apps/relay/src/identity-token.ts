const METADATA_IDENTITY_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const METADATA_TIMEOUT_MS = 3_000;
const RENEW_BEFORE_EXPIRY_MS = 300_000;

export function createIdentityTokenSource(
  audience: string,
  identityUrl = METADATA_IDENTITY_URL,
): () => Promise<string> {
  const query = new URLSearchParams({ audience, format: 'full' });
  let token = '';
  let renewAt = 0;
  return async () => {
    if (Date.now() < renewAt) return token;
    const response = await fetch(`${identityUrl}?${query.toString()}`, {
      headers: { 'metadata-flavor': 'Google' },
      signal: AbortSignal.timeout(METADATA_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new Error(`The metadata server answered with ${String(response.status)}`);
    }
    token = (await response.text()).trim();
    renewAt = readExpiryMs(token) - RENEW_BEFORE_EXPIRY_MS;
    return token;
  };
}

function readExpiryMs(jwt: string): number {
  const claims = Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString();
  return (JSON.parse(claims) as { readonly exp: number }).exp * 1_000;
}
