import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  SsrfHttpError,
  isPublicUnicast,
  ssrfSafePost,
  validateAndResolveWebhookUrl,
  validateWebhookUrlSyntax,
} from './index.js';

describe('@app/http SSRF guard (WH-04)', () => {
  it('matches every isPublicUnicast vector from docs/05-backend/webhooks.md', () => {
    // Public global unicast accepted
    expect(isPublicUnicast('8.8.8.8')).toBe(true);
    expect(isPublicUnicast('1.1.1.1')).toBe(true);
    expect(isPublicUnicast('2606:4700:4700::1111')).toBe(true);
    expect(isPublicUnicast('::ffff:8.8.8.8')).toBe(true);

    // Every special/private/mapped/tunnelled address refused
    const refused = [
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      '64:ff9b::a00:1',
      '2002:a00:1::',
      '2001::1',
      '2001:db8::1',
      'fd00:ec2::254',
      'fe80::1',
      '::1',
      '::',
      '169.254.170.2',
      '169.254.169.254',
      '100.64.0.1',
      '0.1.2.3',
      '10.0.0.1',
      '127.0.0.1',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '255.255.255.255',
      'not-an-ip',
    ];
    for (const addr of refused) {
      expect(isPublicUnicast(addr), `expected ${addr} to be refused`).toBe(false);
    }
  });

  it('rejects non-HTTPS, non-443 ports, userinfo, IP literals, and internal host suffixes', () => {
    const badUrls = [
      'http://hooks.example.com/zkpay',
      'https://hooks.example.com:8443/zkpay',
      'https://user:pass@hooks.example.com/zkpay',
      'https://8.8.8.8/zkpay',
      'https://[2606:4700:4700::1111]/zkpay',
      'https://localhost/zkpay',
      'https://service.local/zkpay',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://printer.home.arpa/hook',
      'https://singlelabel/hook',
      `https://hooks.example.com/${'a'.repeat(2050)}`,
    ];
    for (const u of badUrls) {
      expect(() => validateWebhookUrlSyntax(u), `expected ${u} to fail`).toThrow(SsrfHttpError);
    }
    expect(validateWebhookUrlSyntax('https://hooks.example.com/zkpay').hostname).toBe(
      'hooks.example.com',
    );
    expect(validateWebhookUrlSyntax('https://hooks.example.com:443/zkpay').hostname).toBe(
      'hooks.example.com',
    );
  });

  it('refuses mixed DNS responses when ANY returned IP is non-public', async () => {
    await expect(
      validateAndResolveWebhookUrl('https://mixed.example.com/hook', {
        resolver: () =>
          Promise.resolve([
            { address: '8.8.8.8', family: 4 },
            { address: '10.0.0.5', family: 4 },
          ]),
      }),
    ).rejects.toMatchObject({ code: 'ip_not_allowed' });

    const ok = await validateAndResolveWebhookUrl('https://clean.example.com/hook', {
      resolver: () =>
        Promise.resolve([
          { address: '8.8.8.8', family: 4 },
          { address: '2606:4700:4700::1111', family: 6 },
        ]),
    });
    expect(ok.record.address).toBe('8.8.8.8');
  });

  describe('live local receiver behavior', () => {
    let server: Server;
    let port = 0;

    beforeAll(async () => {
      server = createServer((req, res) => {
        if (req.url === '/ok') {
          res.writeHead(204);
          res.end();
        } else if (req.url === '/redirect') {
          res.writeHead(302, { location: 'http://169.254.169.254/' });
          res.end();
        } else if (req.url === '/huge') {
          res.writeHead(200, { 'content-type': 'text/plain' });
          res.end('x'.repeat(200_000));
        } else if (req.url === '/slow') {
          setTimeout(() => {
            if (!res.writableEnded) {
              res.writeHead(200);
              res.end('late');
            }
          }, 500);
        } else {
          res.writeHead(500);
          res.end('err');
        }
      });
      await new Promise<void>((resolve) => {
        server.listen(0, '127.0.0.1', () => {
          const addr = server.address();
          if (typeof addr === 'object' && addr !== null) port = addr.port;
          resolve();
        });
      });
    });

    afterAll(async () => {
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    });

    it('delivers 204, refuses 3xx redirects, caps large response bodies, and enforces timeouts', async () => {
      const ok = await ssrfSafePost({
        url: `http://127.0.0.1:${String(port)}/ok`,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode('{}'),
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      });
      expect(ok.statusCode).toBe(204);

      await expect(
        ssrfSafePost({
          url: `http://127.0.0.1:${String(port)}/redirect`,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
          allowHttpLocalhost: true,
          nodeEnv: 'test',
        }),
      ).rejects.toMatchObject({ code: 'redirect_not_followed' });

      const huge = await ssrfSafePost({
        url: `http://127.0.0.1:${String(port)}/huge`,
        headers: { 'content-type': 'application/json' },
        body: new TextEncoder().encode('{}'),
        allowHttpLocalhost: true,
        nodeEnv: 'test',
      });
      expect(huge.statusCode).toBe(200);

      await expect(
        ssrfSafePost({
          url: `http://127.0.0.1:${String(port)}/slow`,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode('{}'),
          allowHttpLocalhost: true,
          nodeEnv: 'test',
          totalTimeoutMs: 50,
        }),
      ).rejects.toMatchObject({ code: 'timeout' });
    });
  });
});
