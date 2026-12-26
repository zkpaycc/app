import { GrpcTypes } from '@mysten/sui/grpc';
import { GrpcChannels } from '../grpc/channels.js';
import type { CallOptions, RpcProviderPool } from '../provider-pool.js';
import { reachesHeight } from '../reaches-height.js';
import type { ProviderEntry } from '../rpc-config.js';
import {
  CHECKPOINT_FIELDS,
  DIGEST_FIELDS,
  toSuiCheckpoint,
  toSuiDigest,
  type SuiCheckpoint,
} from './sui-checkpoint.js';

const GET_SERVICE_INFO = '/sui.rpc.v2.LedgerService/GetServiceInfo';
const GET_CHECKPOINT = '/sui.rpc.v2.LedgerService/GetCheckpoint';
const SUBSCRIBE_CHECKPOINTS = '/sui.rpc.v2.SubscriptionService/SubscribeCheckpoints';

/** Sui makes about four checkpoints a second, so this much silence means a dead connection. */
const STREAM_SILENCE_TIMEOUT_MS = 30_000;

/**
 * Reads checkpoints over native HTTP/2, which every Sui node speaks. Some, like those of PublicNode,
 * refuse the gRPC-web that the Sui SDK uses.
 */
export class SuiCheckpointClient {
  private readonly channels = new GrpcChannels();

  constructor(private readonly pool: RpcProviderPool) {}

  close(): void {
    this.channels.close();
  }

  readTip(atLeast: bigint): Promise<bigint> {
    return this.pool.read(
      'GetServiceInfo',
      { methodClass: 'head', requireTransport: 'grpc', ...reachesHeight(atLeast) },
      async (provider, signal) => {
        const { checkpointHeight } = await getServiceInfo(this.channels, provider, signal);
        if (checkpointHeight === undefined) throw new Error('The node names no newest checkpoint');
        return checkpointHeight;
      },
    );
  }

  readCheckpoint(sequenceNumber: bigint): Promise<SuiCheckpoint> {
    const options = { methodClass: 'block', fields: CHECKPOINT_FIELDS } as const;
    return this.getCheckpoint(sequenceNumber, options, toSuiCheckpoint);
  }

  readDigest(sequenceNumber: bigint): Promise<string> {
    const options = { methodClass: 'finality', fields: DIGEST_FIELDS } as const;
    return this.getCheckpoint(sequenceNumber, options, toSuiDigest);
  }

  async subscribe(
    signal: AbortSignal,
    onCheckpoint: (checkpoint: SuiCheckpoint) => Promise<void>,
  ): Promise<void> {
    const request = GrpcTypes.SubscribeCheckpointsRequest.toBinary({
      readMask: { paths: CHECKPOINT_FIELDS },
    });
    await this.pool.stream('grpc', signal, async (provider) => {
      const stream = this.channels.openStream(provider, SUBSCRIBE_CHECKPOINTS, {
        signal,
        silenceTimeoutMs: STREAM_SILENCE_TIMEOUT_MS,
        async onMessage(message) {
          const { checkpoint } = GrpcTypes.SubscribeCheckpointsResponse.fromBinary(message);
          if (checkpoint) await onCheckpoint(toSuiCheckpoint(checkpoint));
        },
      });
      stream.send(request);
      stream.end();
      await stream.done;
    });
  }

  private getCheckpoint<T>(
    sequenceNumber: bigint,
    { fields, methodClass }: Pick<CallOptions, 'methodClass'> & { readonly fields: string[] },
    parse: (checkpoint: GrpcTypes.Checkpoint) => T,
  ): Promise<T> {
    const request = GrpcTypes.GetCheckpointRequest.toBinary({
      checkpointId: { oneofKind: 'sequenceNumber', sequenceNumber },
      readMask: { paths: fields },
    });
    return this.pool.read(
      'GetCheckpoint',
      { methodClass, requireTransport: 'grpc' },
      async (provider, signal) => {
        const response = await this.channels.unary(provider, GET_CHECKPOINT, request, signal);
        const { checkpoint } = GrpcTypes.GetCheckpointResponse.fromBinary(response);
        if (checkpoint?.sequenceNumber !== sequenceNumber) {
          throw new Error(`The node lacks checkpoint ${sequenceNumber.toString(10)}`);
        }
        return parse(checkpoint);
      },
    );
  }
}

export async function readSuiChainId(
  provider: ProviderEntry,
  signal: AbortSignal,
): Promise<string> {
  const channels = new GrpcChannels();
  try {
    const { chainId } = await getServiceInfo(channels, provider, signal);
    if (chainId === undefined) throw new Error('The node does not name its chain');
    return chainId;
  } finally {
    channels.close();
  }
}

async function getServiceInfo(
  channels: GrpcChannels,
  provider: ProviderEntry,
  signal: AbortSignal,
): Promise<GrpcTypes.GetServiceInfoResponse> {
  const request = GrpcTypes.GetServiceInfoRequest.toBinary({});
  const response = await channels.unary(provider, GET_SERVICE_INFO, request, signal);
  return GrpcTypes.GetServiceInfoResponse.fromBinary(response);
}
