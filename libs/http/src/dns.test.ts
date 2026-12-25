import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { startDnsServer, type LocalDnsServer } from '../../../test/dns-server.js';
import { resolveHost } from './dns.js';

const IPV4 = { address: '8.8.8.8', family: 4 };
const IPV6 = { address: '2606:4700:4700::1111', family: 6 };
const IPV4_BYTES = [8, 8, 8, 8];
const IPV6_BYTES = [0x26, 0x06, 0x47, 0, 0x47, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0x11, 0x11];

describe('resolveHost', () => {
  let server: LocalDnsServer;

  beforeEach(async () => {
    server = await startDnsServer({
      'both.example.com': { A: IPV4_BYTES, AAAA: IPV6_BYTES },
      'four.example.com': { A: IPV4_BYTES },
      'six.example.com': { AAAA: IPV6_BYTES },
      'empty.example.com': {},
      'half.example.com': { A: IPV4_BYTES, AAAA: 'silent' },
      'silent.example.com': { A: 'silent', AAAA: 'silent' },
    });
  });

  afterEach(async () => {
    await server.close();
  });

  const resolve = (hostname: string, timeoutMs = 1_000) =>
    resolveHost(hostname, { timeoutMs, servers: [server.address] });

  it.each([
    ['both.example.com', [IPV4, IPV6]],
    ['four.example.com', [IPV4]],
    ['six.example.com', [IPV6]],
  ])('finds the addresses of %s', async (hostname, records) => {
    expect(await resolve(hostname)).toEqual(records);
  });

  it.each(['empty.example.com', 'missing.example.com'])(
    'fails for %s, which has no address',
    async (hostname) => {
      await expect(resolve(hostname)).rejects.toMatchObject({ code: 'dns_failed' });
    },
  );

  it('uses the address it got when the question for the other kind stays unanswered', async () => {
    expect(await resolve('half.example.com')).toEqual([IPV4]);
  });

  it('gives up on a silent server in time', async () => {
    const startedAt = performance.now();
    await expect(resolve('silent.example.com', 200)).rejects.toMatchObject({ code: 'dns_timeout' });
    expect(performance.now() - startedAt).toBeLessThan(600);
  });

  it('leaves the threads of the process free while a server stays silent', async () => {
    const waiting = Array.from({ length: 16 }, () =>
      resolve('silent.example.com').catch(() => 'silent'),
    );
    const first = await Promise.race([
      Promise.any(waiting),
      readFile(fileURLToPath(import.meta.url)).then(() => 'read'),
    ]);
    expect(first).toBe('read');
    await Promise.all(waiting);
  });
});
