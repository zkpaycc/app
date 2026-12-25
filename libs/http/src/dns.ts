import { Resolver } from 'node:dns/promises';
import { SsrfHttpError } from './ssrf-error.js';

const DNS_TIMEOUT_MS = 2_000;
const TRIES = 2;

export interface DnsRecord {
  readonly address: string;
  readonly family: 4 | 6;
}

export type DnsResolver = (hostname: string) => Promise<readonly DnsRecord[]>;

export interface ResolveHostOptions {
  readonly timeoutMs?: number;
  /** As `address:port`. Without them, the servers of the machine. */
  readonly servers?: readonly string[];
}

/**
 * Asks the DNS servers directly. `dns.lookup` would hold one of the few threads of the process
 * until a silent server gives up, which can take minutes, and nobody else could look up a name.
 */
export async function resolveHost(
  hostname: string,
  { timeoutMs = DNS_TIMEOUT_MS, servers }: ResolveHostOptions = {},
): Promise<readonly DnsRecord[]> {
  const resolver = new Resolver({ timeout: Math.ceil(timeoutMs / (TRIES + 1)), tries: TRIES });
  if (servers !== undefined) resolver.setServers(servers);
  const limit = setTimeout(() => {
    resolver.cancel();
  }, timeoutMs);
  try {
    const [ipv4, ipv6] = await Promise.allSettled([
      resolver.resolve4(hostname),
      resolver.resolve6(hostname),
    ]);
    const records = [...recordsOf(ipv4, 4), ...recordsOf(ipv6, 6)];
    if (records.length > 0) return records;
    throw [ipv4, ipv6].some(isUnanswered)
      ? new SsrfHttpError('dns_timeout', `No answer from DNS for ${hostname}`)
      : new SsrfHttpError('dns_failed', `No address found for ${hostname}`);
  } finally {
    clearTimeout(limit);
  }
}

function recordsOf(answer: PromiseSettledResult<string[]>, family: 4 | 6): DnsRecord[] {
  return answer.status === 'fulfilled'
    ? answer.value.map((address) => ({ address, family }))
    : [];
}

function isUnanswered(answer: PromiseSettledResult<unknown>): boolean {
  if (answer.status === 'fulfilled') return false;
  const { code } = answer.reason as NodeJS.ErrnoException;
  return code === 'ETIMEOUT' || code === 'ECANCELLED';
}
