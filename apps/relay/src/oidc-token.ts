const DEFAULT_METADATA_BASE_URL =
  'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/identity';
const REFRESH_MARGIN_MS = 300_000;
const METADATA_TIMEOUT_MS = 3_000;

export type RealtimeAuthTokenProvider = () => Promise<string | undefined>;

function decodeJwtExpMs(jwt: string): number | null {
  const parts = jwt.split('.');
  if (parts.length !== 3 || parts[1] === undefined) return null;
  try {
    const payload = JSON.parse(
      Buffer.from(parts[1], 'base64url').toString('utf8'),
    ) as { readonly exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      ? payload.exp * 1_000
      : null;
  } catch {
    return null;
  }
}

export function createGcpMetadataOidcProvider(
  audience: string,
  options?: {
    readonly metadataUrl?: string;
    readonly fetchFn?: typeof fetch;
    readonly nowFn?: () => number;
  },
): RealtimeAuthTokenProvider {
  const baseUrl = options?.metadataUrl ?? DEFAULT_METADATA_BASE_URL;
  const fetchFn = options?.fetchFn ?? fetch;
  const nowFn = options?.nowFn ?? Date.now;

  let cachedToken: string | undefined;
  let cachedExpiresAtMs = 0;
  let inflight: Promise<string> | undefined;

  async function refreshToken(): Promise<string> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, METADATA_TIMEOUT_MS);
    timer.unref();
    try {
      const url = `${baseUrl}?audience=${encodeURIComponent(audience)}&format=full`;
      const res = await fetchFn(url, {
        method: 'GET',
        headers: { 'Metadata-Flavor': 'Google' },
        signal: controller.signal,
      });
      if (!res.ok) {
        throw new Error(`GCP metadata OIDC token fetch failed with HTTP ${String(res.status)}`);
      }
      const token = (await res.text()).trim();
      if (token.length === 0) {
        throw new Error('GCP metadata OIDC token response was empty');
      }
      const expMs = decodeJwtExpMs(token);
      cachedToken = token;
      cachedExpiresAtMs = expMs ?? nowFn() + 3_000_000;
      return token;
    } finally {
      clearTimeout(timer);
    }
  }

  return async (): Promise<string> => {
    if (cachedToken !== undefined && nowFn() < cachedExpiresAtMs - REFRESH_MARGIN_MS) {
      return cachedToken;
    }
    if (inflight === undefined) {
      inflight = refreshToken().finally(() => {
        inflight = undefined;
      });
    }
    return inflight;
  };
}
