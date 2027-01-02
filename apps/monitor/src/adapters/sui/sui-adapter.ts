import { SuiCheckpointClient, finalityOf } from '@app/chain';
import type {
  BlockAdapter,
  BlockAdapterOptions,
  BlockScanner,
  BlockStreamer,
} from '../../core/adapter.js';
import { SuiRecordReader } from './sui-records.js';

export function createSuiAdapter({
  network,
  pool,
  registry,
}: BlockAdapterOptions): BlockAdapter {
  const client = new SuiCheckpointClient(pool);
  const records = new SuiRecordReader(network, registry);
  const { depth } = finalityOf(registry, network);

  const scanner: BlockScanner = {
    tip: (atLeast) => client.readTip(atLeast),
    readBlock: async (height) => records.read(await client.readCheckpoint(height)),
    finalHeight: async () => (await client.readHighestTip()) - depth,
    viewTransaction: ({ txHash, besides }) =>
      client.viewTransaction(txHash, besides, ({ newestCheckpoint, execution }) => ({
        finalHeight: newestCheckpoint - depth,
        found: execution && {
          height: execution.sequenceNumber,
          time: execution.time,
          ...records.readMoves(execution),
        },
      })),
  };
  const streamer: BlockStreamer = {
    stream: ({ signal, onBlock }) =>
      client.subscribe(signal, async (checkpoint) => {
        await onBlock(records.read(checkpoint));
      }),
  };
  return {
    family: 'sui',
    network,
    scanner,
    ...(pool.canStream('grpc') ? { streamer } : {}),
    close: () => {
      client.close();
    },
  };
}
