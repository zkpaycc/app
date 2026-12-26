import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';

type Variables = Readonly<Record<string, unknown>>;

export interface GraphqlTestServer {
  readonly url: string;
  /** Gives the data for a query with these variables. */
  answer: (variables: Variables) => object;
  close(): void;
}

export async function startGraphqlServer(
  answer: GraphqlTestServer['answer'],
): Promise<GraphqlTestServer> {
  const server = createServer((request, response) => {
    void json(request).then((body) => {
      const { variables = {} } = body as { readonly variables?: Variables };
      response.end(JSON.stringify({ data: started.answer(variables) }));
    });
  });
  await once(server.listen(0, '127.0.0.1'), 'listening');
  const started: GraphqlTestServer = {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/graphql`,
    answer,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
  return started;
}
