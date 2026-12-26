import { SuiCheckpointClient } from '@app/chain';
import type {
  BlockScanner,
  BlockStreamer,
  FamilyAdapter,
  FinalityProver,
  MonitorFamilyInput,
} from './adapter.js';
import { SuiRecordReader } from './sui-records.js';

/** Follows Sui checkpoints, which are final as soon as they exist. */
export function createSuiAdapter({ network, pool, registry }: MonitorFamilyInput): FamilyAdapter {
  const client = new SuiCheckpointClient(pool);
  const records = new SuiRecordReader(network, registry);

  const scanner: BlockScanner = {
    tip: (atLeast) => client.readTip(atLeast),
    readBlock: async (height, payments) =>
      records.read(await client.readCheckpoint(height), payments),
  };
  const finality: FinalityProver = {
    readFinalChain: async (atLeast) => ({
      height: await client.readTip(atLeast),
      hashAt: async (height) => (await client.readCheckpoint(height)).digest,
    }),
  };
  const streamer: BlockStreamer = {
    stream: ({ signal, payments, onBlock }) =>
      client.subscribe(signal, async (checkpoint) => {
        await onBlock(await records.read(checkpoint, payments));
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
