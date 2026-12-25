import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface GraphqlTestServer {
  readonly url: string;
  /** The answer to every query. */
  data: object;
  close(): void;
}

export async function startGraphqlServer(data: object): Promise<GraphqlTestServer> {
  const server = createServer((_, response) => {
    response.end(JSON.stringify({ data: started.data }));
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const started: GraphqlTestServer = {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/graphql`,
    data,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return started;
}
