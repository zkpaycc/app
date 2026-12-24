import { RegistryProvider, RpcProviderPool } from '@app/chain';
import { GrpcTypes } from '@mysten/sui/grpc';
import { expect, it } from 'vitest';
import {
  finishResponse,
  grpcFrame,
  startGrpcServer,
  startResponse,
} from '../../../../test/grpc-server.js';
import type { ScannedBlock } from './adapter.js';
import { SuiMonitorAdapter } from './sui.js';

const NETWORK = 'sui:mainnet';

it('delivers the checkpoints of the live stream', async () => {
  const server = await startGrpcServer();
  server.handle = (stream) => {
    startResponse(stream);
    for (const sequenceNumber of [7n, 8n]) {
      const response = GrpcTypes.SubscribeCheckpointsResponse.create({
        cursor: sequenceNumber,
        checkpoint: {
          sequenceNumber,
          digest: `digest-${String(sequenceNumber)}`,
          summary: { previousDigest: `digest-${String(sequenceNumber - 1n)}` },
        },
      });
      stream.write(grpcFrame(GrpcTypes.SubscribeCheckpointsResponse.toBinary(response)));
    }
    finishResponse(stream, 0);
  };
  const adapter = new SuiMonitorAdapter({
    network: NETWORK,
    pool: new RpcProviderPool({
      network: NETWORK,
      providers: [
        {
          name: 'local',
          url: server.url,
          transport: 'grpc',
          capabilities: { trace: false, archive: false, maxLogRange: 1, maxOrList: 1 },
        },
      ],
    }),
    registry: new RegistryProvider({ nodeEnv: 'test' }).client,
  });
  const blocks: ScannedBlock[] = [];

  await adapter.streamBlocks({
    signal: new AbortController().signal,
    watch: {
      mayContain: () => false,
      lookup: () => undefined,
      resolve: () => Promise.resolve(undefined),
      isEmpty: () => true,
      all: () => [],
      addressPages: async function* () {
        yield await Promise.resolve([]);
      },
      onAddressAdded: () => () => undefined,
    },
    resumeAfter: () => Promise.resolve(undefined),
    onBlock(block) {
      blocks.push(block);
      return Promise.resolve();
    },
  });

  expect(blocks.map(({ header }) => header)).toMatchObject([
    { number: 7n, hash: 'digest-7', parentHash: 'digest-6' },
    { number: 8n, hash: 'digest-8', parentHash: 'digest-7' },
  ]);
  adapter.close();
  await server.close();
});
