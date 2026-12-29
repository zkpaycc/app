import type { Server, ServerResponse } from 'node:http';

/** Google reuses a connection for up to 600 s, and a request that meets a closing one is lost. */
const REST_MS = 620_000;

export function keepConnections(server: Server): void {
  server.keepAliveTimeout = REST_MS;
  server.on('request', (_request, response: ServerResponse) => {
    response.once('close', () => {
      if (!server.listening) server.closeIdleConnections();
    });
  });
}
