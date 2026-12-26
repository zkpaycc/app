import { GrpcTypes } from '@mysten/sui/grpc';
import {
  finishResponse,
  grpcFrame,
  onGrpcMessage,
  startGrpcServer,
  startResponse,
} from '../grpc-server.js';

type Checkpoint = Parameters<typeof GrpcTypes.Checkpoint.create>[0];

const NOT_FOUND = 5;

/** A Sui node over real gRPC that serves the checkpoints it is given. */
export class SuiNode {
  readonly checkpoints = new Map<bigint, GrpcTypes.Checkpoint>();
  /** The fields that each request for a checkpoint named. */
  readonly askedFields: (readonly string[] | undefined)[] = [];

  private constructor(
    readonly url: string,
    readonly close: () => Promise<void>,
  ) {}

  static async start(): Promise<SuiNode> {
    const server = await startGrpcServer();
    const node = new SuiNode(server.url, () => server.close());
    server.handle = (stream, headers) => {
      onGrpcMessage(stream, (request) => {
        const answers = node.answer(headers[':path']?.split('/').at(-1), request);
        startResponse(stream);
        for (const answer of answers) stream.write(grpcFrame(answer));
        finishResponse(stream, answers.length === 0 ? NOT_FOUND : 0);
      });
    };
    return node;
  }

  /** What `checkpoint` leaves out gets a value of its own. */
  addCheckpoint(sequenceNumber: bigint, checkpoint: Checkpoint = {}): void {
    this.checkpoints.set(
      sequenceNumber,
      GrpcTypes.Checkpoint.create({
        sequenceNumber,
        digest: `digest-${String(sequenceNumber)}`,
        summary: {
          previousDigest: `digest-${String(sequenceNumber - 1n)}`,
          timestamp: { seconds: 1_798_000_000n + sequenceNumber, nanos: 696_000_000 },
        },
        ...checkpoint,
      }),
    );
  }

  private answer(method: string | undefined, request: Uint8Array): readonly Uint8Array[] {
    switch (method) {
      case 'GetServiceInfo': {
        const checkpointHeight = [...this.checkpoints.keys()].at(-1) ?? 0n;
        return [GrpcTypes.GetServiceInfoResponse.toBinary({ checkpointHeight })];
      }
      case 'GetCheckpoint': {
        const { checkpointId, readMask } = GrpcTypes.GetCheckpointRequest.fromBinary(request);
        this.askedFields.push(readMask?.paths);
        const wanted = checkpointId.oneofKind === 'sequenceNumber' && checkpointId.sequenceNumber;
        const checkpoint = this.checkpoints.get(wanted || 0n);
        return checkpoint ? [GrpcTypes.GetCheckpointResponse.toBinary({ checkpoint })] : [];
      }
      case 'SubscribeCheckpoints':
        return [...this.checkpoints.values()].map((checkpoint) =>
          GrpcTypes.SubscribeCheckpointsResponse.toBinary({ checkpoint }),
        );
      default:
        return [];
    }
  }
}
