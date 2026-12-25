import { describe, expect, it } from 'vitest';
import { hashClientIp } from './ip-hash.js';

describe('hashClientIp', () => {
  const hash = (ip: string): string => hashClientIp('ab'.repeat(32), ip).toString('hex');

  it('gives every address of one IPv6 /64 the same hash, however it is written', () => {
    expect(hash('2001:db8:1:2::1')).toBe(hash('2001:0DB8:1:2:ffff:0:0:9'));
    expect(hash('2001:db8:1:2::1')).not.toBe(hash('2001:db8:1:3::1'));
    expect(hash('2001:db8::1')).toBe(hash('2001:db8:0:0:5::'));
  });

  it('keeps IPv4 clients apart, also when written as IPv4-mapped IPv6', () => {
    expect(hash('192.0.2.1')).not.toBe(hash('192.0.2.2'));
    expect(hash('::ffff:192.0.2.1')).not.toBe(hash('::ffff:192.0.2.2'));
  });
});
