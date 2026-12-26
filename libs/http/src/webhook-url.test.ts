import { describe, expect, it } from 'vitest';
import type { DnsRecord } from './dns.js';
import { validateAndResolveWebhookUrl, validateWebhookUrlSyntax } from './webhook-url.js';

const PUBLIC_V4: DnsRecord = { address: '8.8.8.8', family: 4 };
const PUBLIC_V6: DnsRecord = { address: '2606:4700:4700::1111', family: 6 };
const PRIVATE_V4: DnsRecord = { address: '10.0.0.5', family: 4 };

describe('validateWebhookUrlSyntax', () => {
  it.each([
    'https://hooks.example.com/zkpay',
    'https://hooks.example.com:443/zkpay',
    'https://hooks.example.com./zkpay?shop=1',
  ])('accepts %s', (url) => {
    expect(validateWebhookUrlSyntax(url).protocol).toBe('https:');
  });

  it.each([
    ['plain http', 'http://hooks.example.com/zkpay'],
    ['another port', 'https://hooks.example.com:8443/zkpay'],
    ['a user name', 'https://user:pass@hooks.example.com/zkpay'],
    ['an IPv4 literal', 'https://8.8.8.8/zkpay'],
    ['an IPv4 literal written as a number', 'https://2130706433/zkpay'],
    ['an IPv4 literal written in parts', 'https://0x7f.1/zkpay'],
    ['an IPv6 literal', 'https://[2606:4700:4700::1111]/zkpay'],
    ['localhost', 'https://localhost/zkpay'],
    ['localhost with a trailing dot', 'https://localhost./zkpay'],
    ['a name without a dot', 'https://singlelabel/hook'],
    ['a local name', 'https://service.local/zkpay'],
    ['a local name with a trailing dot', 'https://service.local./zkpay'],
    ['the metadata server', 'https://metadata.google.internal/computeMetadata/v1/'],
    ['the metadata server with a trailing dot', 'https://metadata.google.internal./computeMetadata/v1/'],
    ['a home network', 'https://printer.home.arpa/hook'],
    ['no URL', 'hooks.example.com'],
    ['an empty text', ''],
    ['more than 2,048 characters', `https://hooks.example.com/${'a'.repeat(2_050)}`],
  ])('refuses %s', (_reason, url) => {
    expect(() => validateWebhookUrlSyntax(url)).toThrow(
      expect.objectContaining({ code: 'url_not_allowed' }),
    );
  });

  it('accepts a local receiver over http only where that is switched on', () => {
    const url = 'http://127.0.0.1:4321/hook';
    expect(validateWebhookUrlSyntax(url, { allowHttpLocalhost: true, nodeEnv: 'test' }).port).toBe(
      '4321',
    );
    expect(() => validateWebhookUrlSyntax(url, { nodeEnv: 'test' })).toThrow();
    expect(() =>
      validateWebhookUrlSyntax(url, { allowHttpLocalhost: true, nodeEnv: 'production' }),
    ).toThrow();
  });

  it('refuses http to any other host there as well', () => {
    expect(() =>
      validateWebhookUrlSyntax('http://hooks.example.com/zkpay', {
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      }),
    ).toThrow(expect.objectContaining({ code: 'url_not_allowed' }));
  });
});

describe('validateAndResolveWebhookUrl', () => {
  const resolveTo = (...records: DnsRecord[]) =>
    validateAndResolveWebhookUrl('https://hooks.example.com/zkpay', {
      resolver: () => Promise.resolve(records),
    });

  it('returns a checked address to connect to', async () => {
    expect(await resolveTo(PUBLIC_V6)).toMatchObject({ record: PUBLIC_V6 });
  });

  it('prefers IPv4, so that a way out without IPv6 still works', async () => {
    expect(await resolveTo(PUBLIC_V6, PUBLIC_V4)).toMatchObject({ record: PUBLIC_V4 });
  });

  it('refuses a host as soon as one of its addresses is not public', async () => {
    await expect(resolveTo(PUBLIC_V4, PRIVATE_V4)).rejects.toMatchObject({ code: 'ip_not_allowed' });
  });

  it('refuses a host without an address', async () => {
    await expect(resolveTo()).rejects.toMatchObject({ code: 'dns_failed' });
  });
});
