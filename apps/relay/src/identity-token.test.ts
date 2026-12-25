import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createIdentityTokenSource } from './identity-token.js';

describe('createIdentityTokenSource', () => {
  let server: Server;
  let requests: IncomingMessage[];
  let status: number;
  let getToken: () => Promise<string>;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_800_000_000_000 });
    [requests, status] = [[], 200];
    server = createServer((request, response) => {
      requests.push(request);
      response.writeHead(status).end(tokenFor(3_600));
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    const { port } = server.address() as AddressInfo;
    getToken = createIdentityTokenSource(
      'https://live.example.com',
      `http://127.0.0.1:${String(port)}/identity`,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    server.closeAllConnections();
    server.close();
  });

  function tokenFor(seconds: number): string {
    const exp = Math.floor(Date.now() / 1_000) + seconds;
    return ['header', JSON.stringify({ exp }), 'signature']
      .map((part) => Buffer.from(part).toString('base64url'))
      .join('.');
  }

  it('asks Google Cloud for a token that is meant for the receiver', async () => {
    expect(await getToken()).toBe(tokenFor(3_600));
    expect(requests[0]?.url).toBe('/identity?audience=https%3A%2F%2Flive.example.com&format=full');
    expect(requests[0]?.headers['metadata-flavor']).toBe('Google');
  });

  it('uses a token until five minutes before it expires', async () => {
    await getToken();
    vi.setSystemTime(Date.now() + 54 * 60_000);
    await getToken();
    expect(requests).toHaveLength(1);

    vi.setSystemTime(Date.now() + 2 * 60_000);
    expect(await getToken()).toBe(tokenFor(3_600));
    expect(requests).toHaveLength(2);
  });

  it('fails when there is none', async () => {
    status = 404;

    await expect(getToken()).rejects.toThrow('404');
  });
});
