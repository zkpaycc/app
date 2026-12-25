import { once } from 'node:events';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export async function listen(resources: AsyncDisposableStack, server: Server): Promise<string> {
  await once(server.listen(0, '127.0.0.1'), 'listening');
  resources.defer(async () => {
    server.closeAllConnections();
    await once(server.close(), 'close');
  });
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${String(port)}`;
}
