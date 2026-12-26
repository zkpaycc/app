import { once } from 'node:events';
import {
  Agent,
  createServer,
  get,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { keepConnections } from './connections.js';

describe('keepConnections', () => {
  let server: Server;
  let url: string;

  beforeEach(async () => {
    server = createServer();
    keepConnections(server);
    await once(server.listen(0, '127.0.0.1'), 'listening');
    url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });

  afterEach(() => {
    server.closeAllConnections();
  });

  it('lets the server stop as soon as a file that was on its way is out', async () => {
    const asked = once(server, 'request') as Promise<[unknown, ServerResponse]>;
    const file = fetch(url);
    const [, response] = await asked;
    response.write('first line\n');
    const { body } = await file;

    const closed = once(server.close(), 'close');
    response.end('last line\n');

    expect(await new Response(body).text()).toBe('first line\nlast line\n');
    await closed;
  });

  it('keeps a connection for the next request while the server runs', async () => {
    let connections = 0;
    server.on('connection', () => {
      connections += 1;
    });
    server.on('request', (_request, response) => {
      response.end();
    });
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    for (const _request of ['first', 'second']) {
      const [answer] = (await once(get(url, { agent }), 'response')) as [IncomingMessage];
      await once(answer.resume(), 'end');
    }

    expect(connections).toBe(1);
  });
});
