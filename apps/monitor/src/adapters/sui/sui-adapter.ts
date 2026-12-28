import { SuiCheckpointClient, finalityOf } from '@app/chain';
import type {
  BlockAdapter,
  BlockAdapterOptions,
  BlockScanner,
  BlockStreamer,
  FinalityProver,
} from '../../core/adapter.js';
import { SuiRecordReader } from './sui-records.js';

/** Follows Sui checkpoints, resolving finality via `finalityOf` (immediate checkpoint by default). */
export function createSuiAdapter({
  network,
  pool,
  registry,
  confirmations,
}: BlockAdapterOptions): BlockAdapter {
  const client = new SuiCheckpointClient(pool);
  const records = new SuiRecordReader(network, registry);

  const scanner: BlockScanner = {
    tip: (atLeast) => client.readTip(atLeast),
    readBlock: async (height) => records.read(await client.readCheckpoint(height)),
  };
  const finality: FinalityProver = {
    readFinalChain: async (atLeast) => {
      const { depth } = finalityOf(registry, network, confirmations);
      const tip = await client.readTip(atLeast + depth);
      const height = tip > depth ? tip - depth : 0n;
      return {
        height,
        hashAt: (checkpoint) => client.readDigest(checkpoint),
      };
    },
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
    finality,
    ...(pool.canStream('grpc') ? { streamer } : {}),
    close: () => {
      client.close();
    },
  };
}
