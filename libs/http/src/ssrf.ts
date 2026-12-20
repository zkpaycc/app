import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { Agent, ProxyAgent, request as undiciRequest } from 'undici';

export const MAX_URL_LENGTH = 2048;
export const MAX_RESPONSE_BODY_BYTES = 65536;
export const DEFAULT_DNS_TIMEOUT_MS = 2_000;
export const DEFAULT_CONNECT_TIMEOUT_MS = 3_000;
export const DEFAULT_TOTAL_TIMEOUT_MS = 10_000;

const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa'] as const;

export type SsrfErrorCode =
  | 'url_not_allowed'
  | 'dns_failed'
  | 'dns_timeout'
  | 'ip_not_allowed'
  | 'redirect_not_followed'
  | 'timeout'
  | 'network_error';

export class SsrfHttpError extends Error {
  readonly code: SsrfErrorCode;

  constructor(code: SsrfErrorCode, message: string) {
    super(message);
    this.name = 'SsrfHttpError';
    this.code = code;
  }
}

function parseIpv4ToUint32(address: string): number | null {
  const parts = address.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(0|[1-9][0-9]{0,2})$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function inCidr4(ip: number, base: number, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ip & mask) === (base & mask);
}

function isPublicUnicastV4(address: string): boolean {
  const ip = parseIpv4ToUint32(address);
  if (ip === null) return false;

  // Reject every non-public-unicast IANA IPv4 special-purpose range (matches ipaddr.js range() === 'unicast')
  const blocked: readonly (readonly [number, number])[] = [
    [0x00000000, 8], // 0.0.0.0/8 "This network"
    [0x0a000000, 8], // 10.0.0.0/8 Private-Use
    [0x64400000, 10], // 100.64.0.0/10 Shared Address Space (CGNAT)
    [0x7f000000, 8], // 127.0.0.0/8 Loopback
    [0xa9fe0000, 16], // 169.254.0.0/16 Link-Local (incl. 169.254.169.254 / 169.254.170.2 metadata)
    [0xac100000, 12], // 172.16.0.0/12 Private-Use
    [0xc0000000, 24], // 192.0.0.0/24 IETF Protocol Assignments
    [0xc0000200, 24], // 192.0.2.0/24 TEST-NET-1
    [0xc0586300, 24], // 192.88.99.0/24 6to4 Relay Anycast
    [0xc0a80000, 16], // 192.168.0.0/16 Private-Use
    [0xc6120000, 15], // 198.18.0.0/15 Benchmarking
    [0xc6336400, 24], // 198.51.100.0/24 TEST-NET-2
    [0xcb007100, 24], // 203.0.113.0/24 TEST-NET-3
    [0xe0000000, 4], // 224.0.0.0/4 Multicast
    [0xf0000000, 4], // 240.0.0.0/4 Reserved & Limited Broadcast (255.255.255.255)
  ];

  for (const [base, prefix] of blocked) {
    if (inCidr4(ip, base, prefix)) return false;
  }
  return true;
}

function parseIpv6ToGroups(address: string): number[] | null {
  // Strip optional zone id if present — zone-scoped addresses are link-local and rejected anyway
  if (address.includes('%')) return null;
  let working = address.toLowerCase();

  // Convert trailing dotted IPv4 (e.g., ::ffff:8.8.8.8) into two 16-bit hex groups
  const lastColon = working.lastIndexOf(':');
  if (lastColon !== -1 && working.slice(lastColon + 1).includes('.')) {
    const ipv4 = parseIpv4ToUint32(working.slice(lastColon + 1));
    if (ipv4 === null) return null;
    const hi = ((ipv4 >>> 16) & 0xffff).toString(16);
    const lo = (ipv4 & 0xffff).toString(16);
    working = `${working.slice(0, lastColon)}:${hi}:${lo}`;
  }

  const halves = working.split('::');
  if (halves.length > 2) return null;

  const parsePart = (part: string): number[] | null => {
    if (part.length === 0) return [];
    const tokens = part.split(':');
    const out: number[] = [];
    for (const tok of tokens) {
      if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
      out.push(Number.parseInt(tok, 16));
    }
    return out;
  };

  if (halves.length === 1) {
    const groups = parsePart(halves[0] ?? '');
    return groups !== null && groups.length === 8 ? groups : null;
  }

  const left = parsePart(halves[0] ?? '');
  const right = parsePart(halves[1] ?? '');
  if (left === null || right === null) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

/**
 * Strict allowlist check matching `05-backend/webhooks.md` "SSRF guard":
 * accepts ONLY public global unicast IPv4 or IPv6 addresses (unwrapping IPv4-mapped `::ffff:0:0/96`
 * and refusing NAT64, 6to4, Teredo, ULA, link-local, loopback, CGNAT, RFC1918, metadata, multicast).
 */
export function isPublicUnicast(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    return isPublicUnicastV4(address);
  }
  if (family !== 6) {
    return false;
  }

  const g = parseIpv6ToGroups(address);
  if (g === null) return false;

  const g0 = g[0] ?? 0;
  const g1 = g[1] ?? 0;
  const g2 = g[2] ?? 0;
  const g3 = g[3] ?? 0;
  const g4 = g[4] ?? 0;
  const g5 = g[5] ?? 0;
  const g6 = g[6] ?? 0;
  const g7 = g[7] ?? 0;

  // Unwrap IPv4-mapped IPv6 (`::ffff:0:0/96`) and test the embedded IPv4
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0xffff) {
    const v4 = `${String((g6 >>> 8) & 0xff)}.${String(g6 & 0xff)}.${String((g7 >>> 8) & 0xff)}.${String(g7 & 0xff)}`;
    return isPublicUnicastV4(v4);
  }

  // Strictly allow only Global Unicast `2000::/3` (0x2000..0x3fff)
  if (g0 < 0x2000 || g0 > 0x3fff) {
    return false;
  }

  // Exclude special-purpose allocations inside 2000::/3:
  // - 2001::/32 (Teredo)
  if (g0 === 0x2001 && g1 === 0x0000) return false;
  // - 2001:2::/48 (Benchmarking)
  if (g0 === 0x2001 && g1 === 0x0002 && g2 === 0x0000) return false;
  // - 2001:10::/28 (ORCHID) and 2001:20::/28 (ORCHIDv2)
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0010) return false;
  if (g0 === 0x2001 && (g1 & 0xfff0) === 0x0020) return false;
  // - 2001:db8::/32 (Documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return false;
  // - 2002::/16 (6to4)
  if (g0 === 0x2002) return false;

  return true;
}

export interface DnsRecord {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<readonly DnsRecord[]>;

export interface ValidateWebhookUrlOptions {
  /** Local-dev/test escape hatch ONLY; forbidden when `NODE_ENV=production`. */
  readonly allowHttpLocalhost?: boolean;
  readonly nodeEnv?: string;
}

/**
 * Step 1 of `WH-04` SSRF guard: syntactic URL validation (no DNS yet).
 */
export function validateWebhookUrlSyntax(
  rawUrl: string,
  options: ValidateWebhookUrlOptions = {},
): URL {
  if (rawUrl.length === 0 || rawUrl.length > MAX_URL_LENGTH) {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL exceeds allowed length');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SsrfHttpError('url_not_allowed', 'Invalid webhook URL');
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL must not include userinfo');
  }

  const host = parsed.hostname.toLowerCase();
  const isLocalTesting =
    options.allowHttpLocalhost === true &&
    (options.nodeEnv ?? process.env['NODE_ENV']) !== 'production' &&
    (host === 'localhost' || host === '127.0.0.1');

  if (isLocalTesting) {
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new SsrfHttpError('url_not_allowed', 'Unsupported protocol');
    }
    return parsed;
  }

  if (parsed.protocol !== 'https:') {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL must use https');
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL must use port 443');
  }

  const bareHost = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  if (isIP(bareHost) !== 0) {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL hostname must not be an IP literal');
  }
  if (!bareHost.includes('.') || bareHost === 'localhost') {
    throw new SsrfHttpError('url_not_allowed', 'Webhook URL hostname must be a public domain');
  }
  for (const suffix of BLOCKED_HOST_SUFFIXES) {
    if (bareHost.endsWith(suffix)) {
      throw new SsrfHttpError('url_not_allowed', 'Webhook URL hostname uses a blocked suffix');
    }
  }

  return parsed;
}

async function resolveWithTimeout(
  hostname: string,
  resolver: DnsResolver,
  timeoutMs: number,
): Promise<readonly DnsRecord[]> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new SsrfHttpError('dns_timeout', `DNS lookup timed out for ${hostname}`));
      }, timeoutMs);
    });
    return await Promise.race([resolver(hostname), timeoutPromise]);
  } catch (err) {
    if (err instanceof SsrfHttpError) throw err;
    throw new SsrfHttpError('dns_failed', err instanceof Error ? err.message : 'DNS lookup failed');
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const defaultDnsResolver: DnsResolver = async (hostname) => {
  const results = await dnsLookup(hostname, { all: true, order: 'verbatim' });
  return results.map((r) => ({
    address: r.address,
    family: r.family === 6 ? 6 : 4,
  }));
};

export interface CheckedResolution {
  readonly url: URL;
  readonly record: DnsRecord;
}

/**
 * Steps 1 + 2 of `WH-04` SSRF guard: validates URL syntax, resolves A/AAAA once with a 2 s
 * timeout, and requires EVERY returned IP to be public unicast.
 */
export async function validateAndResolveWebhookUrl(
  rawUrl: string,
  options: ValidateWebhookUrlOptions & {
    readonly resolver?: DnsResolver;
    readonly dnsTimeoutMs?: number;
  } = {},
): Promise<CheckedResolution> {
  const url = validateWebhookUrlSyntax(rawUrl, options);
  const host = url.hostname.toLowerCase();

  if (
    options.allowHttpLocalhost === true &&
    (options.nodeEnv ?? process.env['NODE_ENV']) !== 'production' &&
    (host === 'localhost' || host === '127.0.0.1')
  ) {
    return { url, record: { address: '127.0.0.1', family: 4 } };
  }

  const records = await resolveWithTimeout(
    host,
    options.resolver ?? defaultDnsResolver,
    options.dnsTimeoutMs ?? DEFAULT_DNS_TIMEOUT_MS,
  );
  if (records.length === 0) {
    throw new SsrfHttpError('dns_failed', `No A/AAAA records found for ${host}`);
  }
  for (const rec of records) {
    if (!isPublicUnicast(rec.address)) {
      throw new SsrfHttpError(
        'ip_not_allowed',
        `Resolved address for ${host} is not a public unicast IP`,
      );
    }
  }
  const primary = records[0];
  if (primary === undefined) {
    throw new SsrfHttpError('dns_failed', `No A/AAAA records found for ${host}`);
  }
  return { url, record: primary };
}

export interface SsrfPostRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signal?: AbortSignal;
  readonly connectTimeoutMs?: number;
  readonly totalTimeoutMs?: number;
  readonly dnsTimeoutMs?: number;
  readonly resolver?: DnsResolver;
  readonly allowHttpLocalhost?: boolean;
  readonly nodeEnv?: string;
  readonly egressProxyUrl?: string;
}

export interface SsrfPostResponse {
  readonly statusCode: number;
  readonly durationMs: number;
  readonly pinnedAddress: string;
}

/**
 * Full `WH-04` SSRF-safe HTTP POST:
 * - Resolves DNS once and pins the socket connection to the checked IP via custom `lookup`.
 * - Preserves the original hostname for TLS SNI, certificate verification, and the `Host` header.
 * - Never follows redirects (any 3xx fails with `redirect_not_followed`).
 * - Enforces DNS (2 s), connect (3 s), and total (10 s) timeouts + caller `AbortSignal`.
 * - Consumes at most `65,536` response bytes and discards them (never returns/logs response bodies).
 */
export async function ssrfSafePost(req: SsrfPostRequest): Promise<SsrfPostResponse> {
  const start = Date.now();
  const checked = await validateAndResolveWebhookUrl(req.url, {
    ...(req.allowHttpLocalhost !== undefined ? { allowHttpLocalhost: req.allowHttpLocalhost } : {}),
    ...(req.nodeEnv !== undefined ? { nodeEnv: req.nodeEnv } : {}),
    ...(req.resolver !== undefined ? { resolver: req.resolver } : {}),
    ...(req.dnsTimeoutMs !== undefined ? { dnsTimeoutMs: req.dnsTimeoutMs } : {}),
  });

  const totalTimeoutMs = req.totalTimeoutMs ?? DEFAULT_TOTAL_TIMEOUT_MS;
  const connectTimeoutMs = req.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new SsrfHttpError('timeout', 'Webhook request timed out'));
  }, totalTimeoutMs);

  const onExternalAbort = (): void => {
    controller.abort(req.signal?.reason ?? new SsrfHttpError('timeout', 'Webhook request aborted'));
  };
  if (req.signal !== undefined) {
    if (req.signal.aborted) {
      clearTimeout(timer);
      throw new SsrfHttpError('timeout', 'Webhook request aborted');
    }
    req.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const dispatcher =
    req.egressProxyUrl !== undefined && req.egressProxyUrl.length > 0
      ? new ProxyAgent({
          uri: req.egressProxyUrl,
          requestTls: { servername: checked.url.hostname },
        })
      : new Agent({
          connectTimeout: connectTimeoutMs,
          connect: {
            servername: checked.url.hostname,
            lookup: (_hostname, _opts, cb) => {
              cb(null, [{ address: checked.record.address, family: checked.record.family }]);
            },
          },
        });

  try {
    const response = await undiciRequest(checked.url, {
      method: 'POST',
      headers: req.headers,
      body: req.body,
      dispatcher,
      headersTimeout: totalTimeoutMs,
      bodyTimeout: totalTimeoutMs,
      signal: controller.signal,
    });

    // Drain at most 64 KiB and immediately dump/destroy the rest
    let readBytes = 0;
    try {
      for await (const chunk of response.body) {
        readBytes += (chunk as Uint8Array).byteLength;
        if (readBytes >= MAX_RESPONSE_BODY_BYTES) {
          response.body.destroy();
          break;
        }
      }
    } catch {
      // Ignore stream destroy errors once cap is hit
    }

    const durationMs = Math.max(0, Date.now() - start);

    if (response.statusCode >= 300 && response.statusCode < 400) {
      throw new SsrfHttpError(
        'redirect_not_followed',
        `Redirect (${String(response.statusCode)}) refused by SSRF guard`,
      );
    }

    return {
      statusCode: response.statusCode,
      durationMs,
      pinnedAddress: checked.record.address,
    };
  } catch (err) {
    if (err instanceof SsrfHttpError) throw err;
    if (controller.signal.aborted) {
      throw new SsrfHttpError('timeout', 'Webhook request timed out or aborted');
    }
    throw new SsrfHttpError(
      'network_error',
      err instanceof Error ? err.message : 'Outbound HTTP error',
    );
  } finally {
    clearTimeout(timer);
    if (req.signal !== undefined) {
      req.signal.removeEventListener('abort', onExternalAbort);
    }
    await dispatcher.close();
  }
}
