import crypto from 'node:crypto';

/**
 * Computes `HMAC-SHA256(IP_HASH_PEPPER, ip)` as a 32-byte Buffer (`05-backend/README.md`).
 * zkpay never stores or keys on raw client IP addresses.
 */
export function hashClientIp(pepperHex: string, ip: string): Buffer {
  const key = Buffer.from(pepperHex, 'hex');
  if (key.length < 32) {
    throw new RangeError('IP_HASH_PEPPER must decode to at least 32 bytes');
  }
  return crypto.createHmac('sha256', key).update(ip.trim(), 'utf8').digest();
}

export function ipIdempotencyScope(pepperHex: string, ip: string): string {
  return `ip:${hashClientIp(pepperHex, ip).toString('hex')}`;
}
