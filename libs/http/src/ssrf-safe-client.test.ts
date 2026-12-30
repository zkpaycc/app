import { once } from 'node:events';
import { createServer, type RequestListener, type Server } from 'node:http';
import {
  connect as connectTcp,
  createServer as createTcpServer,
  type AddressInfo,
  type Server as TcpServer,
  type Socket,
} from 'node:net';
import tls, { type ConnectionOptions } from 'node:tls';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { eventually } from '../../../test/eventually.js';
import type { DnsRecord } from './dns.js';
import { SsrfSafeClient, type SsrfSafeClientOptions } from './ssrf-safe-client.js';

const MESSAGE = {
  headers: { 'content-type': 'application/json' },
  body: new TextEncoder().encode('{"a":1}'),
};

const portOf = (server: TcpServer): number => (server.address() as AddressInfo).port;

describe('SsrfSafeClient', () => {
  let server: Server;
  let client: SsrfSafeClient;
  let answer: RequestListener;
  let connections: Socket[];
  let bodies: string[];

  beforeEach(async () => {
    [connections, bodies] = [[], []];
    answer = (_request, response) => {
      response.writeHead(204).end();
    };
    server = createServer((request, response) => {
      request.setEncoding('utf8').on('data', (body: string) => {
        bodies.push(body);
        answer(request, response);
      });
    });
    server.on('connection', (socket) => connections.push(socket));
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    open();
  });

  afterEach(async () => {
    client.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const open = (options: SsrfSafeClientOptions = {}): void => {
    client = new SsrfSafeClient({ allowLocalhost: true, ...options });
  };

  const post = (signal?: AbortSignal): Promise<{ readonly statusCode: number }> =>
    client.post({
      ...MESSAGE,
      url: `http://127.0.0.1:${String(portOf(server))}/hook`,
      ...(signal !== undefined && { signal }),
    });

  describe('and a public host', () => {
    const connect = vi.spyOn(tls, 'connect');
    let addresses: Record<string, string>;
    let attempts: ConnectionOptions[];

    beforeEach(() => {
      attempts = [];
      addresses = { 'a.example.com': '8.8.8.8', 'b.example.com': '8.8.8.8' };
      connect.mockImplementation(((options: ConnectionOptions) => {
        attempts.push(options);
        const socket = connectTcp(portOf(server), '127.0.0.1');
        return socket.once('connect', () => socket.emit('secureConnect'));
      }) as unknown as typeof tls.connect);
      open({ resolver });
    });

    afterEach(() => {
      connect.mockReset();
    });

    const resolver = vi.fn((host: string): Promise<DnsRecord[]> =>
      Promise.resolve([{ address: addresses[host] ?? '', family: 4 }]),
    );

    const postTo = (host: string): Promise<{ readonly statusCode: number }> =>
      client.post({ ...MESSAGE, url: `https://${host}/hook` });

    it('asks DNS once and connects to the checked address on 443 under the original name', async () => {
      const hosts: unknown[] = [];
      answer = (request, response) => {
        hosts.push(request.headers.host);
        response.writeHead(204).end();
      };
      resolver.mockClear();

      expect(await postTo('a.example.com')).toEqual({ statusCode: 204 });

      expect(resolver).toHaveBeenCalledTimes(1);
      expect(attempts).toMatchObject([
        { host: '8.8.8.8', port: 443, servername: 'a.example.com' },
      ]);
      expect(hosts).toEqual(['a.example.com']);
    });

    it('omits TLS servername for a local IP literal when allowLocalhost is enabled', async () => {
      await client.post({ ...MESSAGE, url: 'https://127.0.0.1:4199/hook' });

      expect(attempts).toHaveLength(1);
      expect(attempts[0]?.host).toBe('127.0.0.1');
      expect(attempts[0]?.port).toBe(4199);
      expect(attempts[0]?.servername).toBe('');
    });

    it('opens no connection when the host has a private address', async () => {
      addresses['a.example.com'] = '10.20.0.3';

      await expect(postTo('a.example.com')).rejects.toMatchObject({ code: 'ip_not_allowed' });
      expect(attempts).toEqual([]);
    });

    it('sends nothing over an open connection once the host has a private address', async () => {
      await postTo('a.example.com');
      addresses['a.example.com'] = '10.20.0.3';

      await expect(postTo('a.example.com')).rejects.toMatchObject({ code: 'ip_not_allowed' });
      expect(bodies).toHaveLength(1);
    });

    it('shares a connection only between requests to the same host at the same address', async () => {
      await postTo('a.example.com');
      await postTo('a.example.com');
      expect(attempts).toHaveLength(1);

      await postTo('b.example.com');
      expect(attempts).toHaveLength(2);

      addresses['a.example.com'] = '8.8.4.4';
      await postTo('a.example.com');
      expect(attempts).toHaveLength(3);
    });
  });

  describe('and a receiver', () => {
    it('sends the headers and the body, and returns the status', async () => {
      const requests: unknown[] = [];
      answer = ({ method, headers }, response) => {
        requests.push([method, headers['content-type'], headers['content-length']]);
        response.writeHead(204).end();
      };

      expect(await post()).toEqual({ statusCode: 204 });
      expect(requests).toEqual([['POST', 'application/json', '7']]);
      expect(bodies).toEqual(['{"a":1}']);
    });

    it('does not follow a redirect', async () => {
      const paths: unknown[] = [];
      answer = (request, response) => {
        paths.push(request.url);
        response.writeHead(302, { location: '/elsewhere' }).end();
      };

      await expect(post()).rejects.toMatchObject({ code: 'redirect_not_followed' });
      expect(paths).toEqual(['/hook']);
    });

    it('stops reading an answer that has no end', async () => {
      let sentBytes = 0;
      answer = (_request, response) => {
        const chunk = Buffer.alloc(16_384);
        const send = (): void => {
          while (!response.destroyed) {
            sentBytes += chunk.length;
            if (!response.write(chunk)) return;
          }
        };
        response.on('drain', send);
        send();
      };

      expect(await post()).toEqual({ statusCode: 200 });
      expect(sentBytes).toBeLessThan(10_000_000);
    });

    it('gives up with timeout when response headers arrive but the body stalls', async () => {
      open({ limits: { totalMs: 200 } });
      answer = (_request, response) => {
        response.writeHead(200).write('partial');
      };

      await expect(post()).rejects.toMatchObject({ code: 'timeout' });
    });

    it('bounds DNS resolution and HTTP delivery under one unified totalMs budget', async () => {
      const slowResolver = vi.fn(
        (_host: string, signal?: AbortSignal): Promise<DnsRecord[]> =>
          new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
              resolve([{ address: '8.8.8.8', family: 4 }]);
            }, 500);
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(new Error('dns aborted'));
              },
              { once: true },
            );
          }),
      );
      open({ resolver: slowResolver, limits: { totalMs: 120 } });
      const startedAt = performance.now();

      await expect(
        client.post({ ...MESSAGE, url: 'https://slow-dns.example.com/hook' }),
      ).rejects.toMatchObject({ code: 'timeout' });
      expect(performance.now() - startedAt).toBeLessThan(400);
    });

    it('tests an address with the x-zkpay-probe header', async () => {
      const seenHeaders: unknown[] = [];
      answer = (request, response) => {
        seenHeaders.push(request.headers['x-zkpay-probe']);
        response.writeHead(401).end();
      };

      expect(
        await client.probe(`http://127.0.0.1:${String(portOf(server))}/hook`),
      ).toEqual({ statusCode: 401 });
      expect(seenHeaders).toEqual(['1']);
    });

    it('gives up on a receiver that stays silent', async () => {
      open({ limits: { totalMs: 100 } });
      answer = () => {};

      await expect(post()).rejects.toMatchObject({ code: 'timeout' });
    });

    it('gives up sooner on a connection that does not come about', async () => {
      open({ limits: { connectMs: 100 } });
      const silent = createTcpServer().listen(0, '127.0.0.1');
      await once(silent, 'listening');
      const startedAt = performance.now();

      await expect(
        client.post({ ...MESSAGE, url: `https://localhost:${String(portOf(silent))}/hook` }),
      ).rejects.toMatchObject({ code: 'timeout' });

      expect(performance.now() - startedAt).toBeLessThan(5_000);
      silent.close();
    });

    it('lets a receiver take longer to answer than to accept a connection', async () => {
      open({ limits: { connectMs: 50 } });
      answer = (_request, response) => {
        setTimeout(() => response.writeHead(204).end(), 150);
      };

      expect(await post()).toEqual({ statusCode: 204 });
      expect(await post()).toEqual({ statusCode: 204 });
    });

    it('stops when the caller does', async () => {
      const stopping = new AbortController();
      answer = () => {
        stopping.abort();
      };
      const startedAt = performance.now();

      await expect(post(stopping.signal)).rejects.toMatchObject({ code: 'aborted' });

      expect(performance.now() - startedAt).toBeLessThan(5_000);
    });

    it('sends nothing twice when a new connection breaks', async () => {
      answer = ({ socket }) => {
        socket.destroy();
      };

      await expect(post()).rejects.toMatchObject({ code: 'network_error' });
      expect(bodies).toHaveLength(1);
    });
  });

  describe('and its connections', () => {
    it('needs no more of them than it has requests at the same time', async () => {
      const sendInTurn = async (): Promise<void> => {
        for (let i = 0; i < 25; i += 1) await post();
      };

      await Promise.all([sendInTurn(), sendInTurn(), sendInTurn(), sendInTurn()]);

      expect(bodies).toHaveLength(100);
      expect(connections).toHaveLength(4);
    });

    it('sends again when the receiver was just closing all of them', async () => {
      await Promise.all([post(), post()]);
      const closing = [...connections];
      answer = ({ socket }, response) => {
        if (closing.includes(socket)) socket.destroy();
        else response.writeHead(202).end();
      };

      expect(await post()).toEqual({ statusCode: 202 });
      expect(connections).toHaveLength(3);
    });

    it('sends only once more', async () => {
      await post();
      answer = ({ socket }) => {
        socket.destroy();
      };

      await expect(post()).rejects.toMatchObject({ code: 'network_error' });
      expect(bodies).toHaveLength(3);
    });

    it('sends nothing again after an answer that makes no sense', async () => {
      await post();
      answer = ({ socket }) => {
        socket.end('nonsense');
      };

      await expect(post()).rejects.toMatchObject({ code: 'network_error' });
      expect(bodies).toHaveLength(2);
    });

    it('takes a late answer for no other request', async () => {
      open({ limits: { totalMs: 200 } });
      answer = (_request, response) => {
        setTimeout(() => response.writeHead(500).end(), 300);
      };
      await expect(post()).rejects.toMatchObject({ code: 'timeout' });
      answer = (_request, response) => {
        setTimeout(() => response.writeHead(204).end(), 150);
      };

      expect(await post()).toEqual({ statusCode: 204 });
    });

    it('gives each request on a connection its own time', async () => {
      open({ limits: { totalMs: 300 } });
      answer = (_request, response) => {
        setTimeout(() => response.writeHead(204).end(), 200);
      };

      expect(await post()).toEqual({ statusCode: 204 });
      expect(await post()).toEqual({ statusCode: 204 });
      expect(connections).toHaveLength(1);
    });

    it('closes one that nobody has used for a while', async () => {
      open({ limits: { keepIdleMs: 100 } });
      await post();
      const [connection] = connections;

      await eventually(() => {
        expect(connection?.destroyed).toBe(true);
      });
    });

    it('closes all of them in the end', async () => {
      await post();
      const [connection] = connections;
      expect(connection?.destroyed).toBe(false);

      client.close();

      await eventually(() => {
        expect(connection?.destroyed).toBe(true);
      });
    });
  });
});
