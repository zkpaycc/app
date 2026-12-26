import { describe, expect, it } from 'vitest';
import { isPublicUnicast } from './public-address.js';

describe('isPublicUnicast', () => {
  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '100.128.0.1',
    '172.32.0.1',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:4700::1111',
    '2001:200::1',
    '3fff:1000::1',
    '::ffff:8.8.8.8',
  ])('accepts %s', (address) => {
    expect(isPublicUnicast(address)).toBe(true);
  });

  it.each([
    ['this network', '0.1.2.3'],
    ['private use', '10.0.0.1'],
    ['private use', '172.16.0.1'],
    ['private use', '172.31.255.255'],
    ['private use', '192.168.1.1'],
    ['carrier-grade NAT', '100.64.0.1'],
    ['loopback', '127.0.0.1'],
    ['loopback', '::1'],
    ['cloud metadata', '169.254.169.254'],
    ['cloud metadata', '169.254.170.2'],
    ['cloud metadata', 'fd00:ec2::254'],
    ['link local', 'fe80::1'],
    ['link local with a zone', 'fe80::1%eth0'],
    ['an address that names a network card', '2606:4700::1%eth0'],
    ['protocol assignments', '192.0.0.1'],
    ['protocol assignments', '2001::'],
    ['protocol assignments', '2001:1::1'],
    ['protocol assignments', '2001:1ff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['documentation', '192.0.2.1'],
    ['documentation', '198.51.100.1'],
    ['documentation', '203.0.113.1'],
    ['documentation', '2001:db8::1'],
    ['documentation', '3fff::'],
    ['documentation', '3fff:fff:ffff:ffff:ffff:ffff:ffff:ffff'],
    ['benchmarking', '198.19.255.255'],
    ['multicast', '224.0.0.1'],
    ['multicast', 'ff02::1'],
    ['broadcast', '255.255.255.255'],
    ['nothing', '::'],
    ['6to4', '192.88.99.1'],
    ['6to4', '2002:a00:1::'],
    ['NAT64', '64:ff9b::a00:1'],
    ['Teredo', '2001::1'],
    ['an IPv4 loopback inside IPv6', '::ffff:127.0.0.1'],
    ['an IPv4 metadata address inside IPv6', '::ffff:169.254.169.254'],
    ['the same in hexadecimal', '::ffff:a9fe:a9fe'],
    ['no address', 'not-an-ip'],
    ['an octal spelling', '0177.0.0.1'],
  ])('refuses %s: %s', (_kind, address) => {
    expect(isPublicUnicast(address)).toBe(false);
  });
});
