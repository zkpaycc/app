import crypto from 'node:crypto';
import { isIPv6 } from 'node:net';

function ipv6Network64(ip: string): string {
  const [head = '', tail] = ip.split('::');
  const headGroups = head.split(':').filter((group) => group.length > 0);
  const tailGroups = (tail ?? '').split(':').filter((group) => group.length > 0);
  const zeros = new Array<string>(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0');
  return [...headGroups, ...zeros, ...tailGroups]
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(':');
}

/**
 * Computes `HMAC-SHA256(IP_HASH_PEPPER, ip)` as a 32-byte Buffer (`05-backend/README.md`).
 * zkpay never stores or keys on raw client IP addresses. IPv6 clients are keyed by their /64,
 * because one client can use every address in it. IPv4-mapped addresses are kept whole.
 */
export function hashClientIp(pepperHex: string, ip: string): Buffer {
  const key = Buffer.from(pepperHex, 'hex');
  if (key.length < 32) {
    throw new RangeError('IP_HASH_PEPPER must decode to at least 32 bytes');
  }
  const address = ip.trim();
  const client = isIPv6(address) && !address.includes('.') ? ipv6Network64(address) : address;
  return crypto.createHmac('sha256', key).update(client, 'utf8').digest();
}

export function ipIdempotencyScope(pepperHex: string, ip: string): string {
  return `ip:${hashClientIp(pepperHex, ip).toString('hex')}`;
}
