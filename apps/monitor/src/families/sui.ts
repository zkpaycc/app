import {
  SuiGrpcPoolClient,
  type RpcProviderPool,
  type SuiCheckpointClient,
  type SuiNormalizedCheckpoint,
} from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import type { BlockScanner, BlockStreamer, FamilyAdapter, FinalityProver } from './adapter.js';
import { SuiRecordReader } from './sui-records.js';

export interface SuiAdapterOptions {
  readonly network: string;
  readonly pool: RpcProviderPool;
  readonly registry: RegistryClient;
  readonly grpcClient?: SuiCheckpointClient;
}

/** Follows Sui checkpoints, which are final as soon as they exist. */
export function createSuiAdapter(options: SuiAdapterOptions): FamilyAdapter {
  const { network, pool, registry, grpcClient } = options;
  const client = grpcClient ?? new SuiGrpcPoolClient(pool);
  const records = new SuiRecordReader(network, registry);

  const getCheckpoint = async (height: bigint): Promise<SuiNormalizedCheckpoint> => {
    const checkpoint = await client.getCheckpoint(height);
    if (checkpoint === null) throw new Error(`No node has Sui checkpoint ${height.toString(10)}`);
    return checkpoint;
  };
  const scanner: BlockScanner = {
    tip: (atLeast) => client.getLatestCheckpointHeight(atLeast),
    readBlock: async (height, payments) => records.read(await getCheckpoint(height), payments),
  };
  const finality: FinalityProver = {
    finalHeight: (atLeast) => scanner.tip(atLeast),
    finalBlockHash: async (height) => (await getCheckpoint(height)).digest,
  };
  const streamer: BlockStreamer = {
    async stream({ signal, payments, onBlock }) {
      await client.subscribeCheckpoints?.(signal, async (checkpoint) => {
        await onBlock(await records.read(checkpoint, payments));
      });
    },
  };
  return {
    family: 'sui',
    network,
    scanner,
    finality,
    ...(pool.canStream('grpc') ? { streamer } : {}),
    close: () => client.close?.(),
  };
}
