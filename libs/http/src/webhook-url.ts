import { isIP } from 'node:net';
import { resolveHost, type DnsRecord, type DnsResolver } from './dns.js';
import { isPublicUnicast } from './public-address.js';
import { SsrfHttpError } from './ssrf-error.js';

const MAX_URL_LENGTH = 2_048;
const BLOCKED_HOST_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa'];
const LOCAL_RECEIVER: DnsRecord = { address: '127.0.0.1', family: 4 };

export interface WebhookUrlOptions {
  /** Any port of this machine, also over http. */
  readonly allowLocalhost?: boolean;
}

export interface ResolveWebhookUrlOptions extends WebhookUrlOptions {
  readonly resolver?: DnsResolver;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export interface CheckedResolution {
  readonly url: URL;
  readonly record: DnsRecord;
}

export function validateWebhookUrlSyntax(rawUrl: string, options: WebhookUrlOptions = {}): URL {
  const url = rawUrl.length > MAX_URL_LENGTH ? null : URL.parse(rawUrl);
  if (url === null) throw notAllowed('is no URL of at most 2,048 characters');
  if (url.username !== '' || url.password !== '') throw notAllowed('must not name a user');
  if (isLocalReceiver(url, options)) return url;

  if (url.protocol !== 'https:') throw notAllowed('must use https');
  if (url.port !== '') throw notAllowed('must use port 443');
  const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isIP(host) !== 0) throw notAllowed('must name a host, not an address');
  if (!host.includes('.') || BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) {
    throw notAllowed('must name a public host');
  }
  return url;
}

/**
 * Asks DNS once and returns the address to connect to, so that a later answer cannot change it.
 * An IPv4 address goes first, as not every way out has IPv6.
 */
export async function validateAndResolveWebhookUrl(
  rawUrl: string,
  options: ResolveWebhookUrlOptions = {},
): Promise<CheckedResolution> {
  const url = validateWebhookUrlSyntax(rawUrl, options);
  if (isLocalReceiver(url, options)) return { url, record: LOCAL_RECEIVER };

  const { resolver, timeoutMs, signal } = options;
  const records =
    resolver !== undefined
      ? await resolver(url.hostname, signal)
      : await resolveHost(url.hostname, {
          ...(timeoutMs !== undefined && { timeoutMs }),
          ...(signal !== undefined && { signal }),
        });
  const record = records.find(({ family }) => family === 4) ?? records[0];
  if (record === undefined) {
    throw new SsrfHttpError('dns_failed', `No address found for ${url.hostname}`);
  }
  if (!records.every(({ address }) => isPublicUnicast(address))) {
    throw new SsrfHttpError('ip_not_allowed', `${url.hostname} has an address that is not public`);
  }
  return { url, record };
}

function isLocalReceiver(
  { protocol, hostname }: URL,
  { allowLocalhost = false }: WebhookUrlOptions,
): boolean {
  return (
    allowLocalhost &&
    ['http:', 'https:'].includes(protocol) &&
    ['localhost', '127.0.0.1'].includes(hostname)
  );
}

function notAllowed(reason: string): SsrfHttpError {
  return new SsrfHttpError('url_not_allowed', `The webhook URL ${reason}`);
}
