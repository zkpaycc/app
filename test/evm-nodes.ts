import { RpcProviderPool, type ProviderEntry } from '@app/chain';
import { startJsonRpcServer, type JsonRpcTestServer } from './json-rpc-server.js';

export type NodeAnswers = JsonRpcTestServer['answers'];

export interface EvmNodes {
  readonly servers: readonly JsonRpcTestServer[];
  /** Asks them in their order. */
  readonly pool: RpcProviderPool;
  close(): void;
}

export async function startEvmNodes(
  network: string,
  nodes: readonly NodeAnswers[],
  capabilitiesOf: (node: number) => ProviderEntry['capabilities'] = () => ({ trace: false }),
): Promise<EvmNodes> {
  const servers = await Promise.all(
    nodes.map(async (answers) => Object.assign(await startJsonRpcServer(), { answers })),
  );
  return {
    servers,
    pool: new RpcProviderPool({
      network,
      providers: servers.map(({ url }, index) => ({
        name: `node ${String(index)}`,
        url,
        capabilities: capabilitiesOf(index),
      })),
    }),
    close() {
      for (const server of servers) server.close();
    },
  };
}
