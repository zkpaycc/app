import { GrpcTypes } from '@mysten/sui/grpc';
import { GrpcChannels, GrpcStatusError } from '../grpc/channels.js';
import { assertKeepsUp } from '../keeps-up.js';
import type { CompanyAnswer, RpcProviderPool } from '../provider-pool.js';
import { highest, reachesHeight } from '../reaches-height.js';
import type { ProviderEntry } from '../rpc-config.js';
import {
  CHECKPOINT_FIELDS,
  TRANSACTION_FIELDS,
  toDate,
  toSuiCheckpoint,
  toSuiExecution,
  type SuiCheckpoint,
  type SuiExecutions,
  type SuiTransactionView,
} from './sui-checkpoint.js';

const GET_SERVICE_INFO = '/sui.rpc.v2.LedgerService/GetServiceInfo';
const GET_CHECKPOINT = '/sui.rpc.v2.LedgerService/GetCheckpoint';
const GET_TRANSACTION = '/sui.rpc.v2.LedgerService/GetTransaction';
const SUBSCRIBE_CHECKPOINTS = '/sui.rpc.v2.SubscriptionService/SubscribeCheckpoints';

/** Sui makes about four checkpoints a second, so this much silence means a dead connection. */
const STREAM_SILENCE_TIMEOUT_MS = 30_000;

const NOT_FOUND = 5;

/** Native HTTP/2, as some nodes, such as PublicNode's, refuse the gRPC-web of the Sui SDK. */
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
      async (provider, signal) => (await this.readNewest(provider, signal)).sequenceNumber,
    );
  }

  async readHighestTip(): Promise<bigint> {
    const heights = await this.pool.readAll(
      'GetServiceInfo',
      { methodClass: 'finality', requireTransport: 'grpc' },
      async (provider, signal) => (await this.readNewest(provider, signal)).sequenceNumber,
    );
    return highest(heights);
  }

  readCheckpoint(sequenceNumber: bigint): Promise<SuiCheckpoint> {
    const request = GrpcTypes.GetCheckpointRequest.toBinary({
      checkpointId: { oneofKind: 'sequenceNumber', sequenceNumber },
      readMask: { paths: CHECKPOINT_FIELDS },
    });
    return this.pool.read(
      'GetCheckpoint',
      { methodClass: 'block', requireTransport: 'grpc' },
      async (provider, signal) => {
        const response = await this.channels.unary(provider, GET_CHECKPOINT, request, signal);
        const { checkpoint } = GrpcTypes.GetCheckpointResponse.fromBinary(response);
        if (checkpoint?.sequenceNumber !== sequenceNumber) {
          throw new Error(`The node lacks checkpoint ${sequenceNumber.toString(10)}`);
        }
        return toSuiCheckpoint(checkpoint, provider);
      },
    );
  }

  /** One provider answers both, for the transaction and for its newest checkpoint. */
  viewTransaction<T>(
    digest: string,
    besides: string | undefined,
    parse: (view: SuiTransactionView) => T,
  ): AsyncIterable<CompanyAnswer<T>> {
    const request = GrpcTypes.GetTransactionRequest.toBinary({
      digest,
      readMask: { paths: TRANSACTION_FIELDS },
    });
    return this.pool.readEach(
      'GetTransaction',
      {
        methodClass: 'transaction',
        requireTransport: 'grpc',
        rateLimitCost: 2,
        besides,
      },
      async (provider, signal) => {
        const [execution, newest] = await Promise.all([
          this.findExecution(provider, request, signal),
          this.readNewest(provider, signal),
        ]);
        assertKeepsUp(newest.time);
        return parse({ newestCheckpoint: newest.sequenceNumber, execution });
      },
    );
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
          if (checkpoint) await onCheckpoint(toSuiCheckpoint(checkpoint, provider));
        },
      });
      stream.send(request);
      stream.end();
      await stream.done;
    });
  }

  private async readNewest(
    provider: ProviderEntry,
    signal: AbortSignal,
  ): Promise<Pick<SuiCheckpoint, 'sequenceNumber' | 'time'>> {
    const { checkpointHeight, timestamp } = await getServiceInfo(this.channels, provider, signal);
    if (checkpointHeight === undefined || timestamp === undefined) {
      throw new Error('The node does not describe its newest checkpoint');
    }
    return { sequenceNumber: checkpointHeight, time: toDate(timestamp) };
  }

  private async findExecution(
    provider: ProviderEntry,
    request: Uint8Array,
    signal: AbortSignal,
  ): Promise<SuiExecutions | null> {
    try {
      const response = await this.channels.unary(provider, GET_TRANSACTION, request, signal);
      const { transaction } = GrpcTypes.GetTransactionResponse.fromBinary(response);
      return transaction === undefined ? null : toSuiExecution(transaction);
    } catch (error) {
      if (error instanceof GrpcStatusError && error.status === NOT_FOUND) return null;
      throw error;
    }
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
