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

export class SuiNode {
  readonly checkpoints = new Map<bigint, GrpcTypes.Checkpoint>();
  readonly askedFields: (readonly string[] | undefined)[] = [];
  /** How old the newest checkpoint is, whatever its own time says. */
  secondsBehind = 0;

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

  private findTransaction(digest: string | undefined): GrpcTypes.ExecutedTransaction | undefined {
    for (const [checkpoint, { transactions, summary }] of this.checkpoints) {
      const found = transactions.find((tx) => tx.digest === digest);
      if (found === undefined) continue;
      const transaction = GrpcTypes.ExecutedTransaction.clone({ ...found, checkpoint });
      return summary?.timestamp ? { ...transaction, timestamp: summary.timestamp } : transaction;
    }
    return undefined;
  }

  private answer(method: string | undefined, request: Uint8Array): readonly Uint8Array[] {
    switch (method) {
      case 'GetServiceInfo': {
        const checkpointHeight = [...this.checkpoints.keys()].at(-1) ?? 0n;
        const seconds = BigInt(Math.floor(Date.now() / 1_000) - this.secondsBehind);
        const timestamp = { seconds, nanos: 0 };
        return [GrpcTypes.GetServiceInfoResponse.toBinary({ checkpointHeight, timestamp })];
      }
      case 'GetTransaction': {
        const { digest } = GrpcTypes.GetTransactionRequest.fromBinary(request);
        const transaction = this.findTransaction(digest);
        return transaction ? [GrpcTypes.GetTransactionResponse.toBinary({ transaction })] : [];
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
