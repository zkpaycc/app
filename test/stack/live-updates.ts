import { createServer } from 'node:http';
import { json } from 'node:stream/consumers';
import { listen } from '../listen.js';

export interface LiveUpdate {
  readonly at: number;
  readonly payment: { readonly id: string; readonly sequence: number };
}

/** Stands in for our Worker at Cloudflare, which passes each update on to open checkout pages. */
export async function takeLiveUpdates(
  resources: AsyncDisposableStack,
): Promise<{ readonly url: string; readonly updates: readonly LiveUpdate[] }> {
  const updates: LiveUpdate[] = [];
  const server = createServer((request, response) => {
    const at = Date.now();
    void json(request).then((body) => {
      const { payment } = body as Pick<LiveUpdate, 'payment'>;
      updates.push({ at, payment });
      response.writeHead(204).end();
    });
  });
  return { url: await listen(resources, server), updates };
}
