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

/** An IPv6 client is keyed by its /64, because it can use every address in it. */
export function hashClientIp(pepperHex: string, ip: string): Buffer {
  const key = Buffer.from(pepperHex, 'hex');
  if (key.length < 32) {
    throw new RangeError('IP_HASH_PEPPER must decode to at least 32 bytes');
  }
  const address = ip.trim();
  const client = isIPv6(address) && !address.includes('.') ? ipv6Network64(address) : address;
  return crypto.createHmac('sha256', key).update(client, 'utf8').digest();
}
