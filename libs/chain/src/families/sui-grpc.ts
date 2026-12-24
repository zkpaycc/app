import { GrpcTypes } from '@mysten/sui/grpc';
import { GrpcChannels } from '../grpc/channels.js';
import type { RpcProviderPool } from '../provider-pool.js';

/**
 * Minimal Sui gRPC v2 `readMask` requesting ONLY the exact fields required by zkpay's monitor:
 * checkpoint header links + transaction sender, execution status, balance changes, and Move events.
 * Omits raw BCS payloads, object contents, and signatures to keep bandwidth & latency minimal.
 */
export const SUI_MONITOR_CHECKPOINT_READ_MASK: readonly string[] = [
  'sequence_number',
  'digest',
  'summary.previous_digest',
  'summary.timestamp',
  'transactions.digest',
  'transactions.transaction.sender',
  'transactions.transaction.kind',
  'transactions.effects.status',
  'transactions.balance_changes',
  'transactions.events.events.event_type',
  'transactions.events.events.json',
];

const PATH_GET_SERVICE_INFO = '/sui.rpc.v2.LedgerService/GetServiceInfo';
const PATH_GET_CHECKPOINT = '/sui.rpc.v2.LedgerService/GetCheckpoint';
const PATH_SUBSCRIBE_CHECKPOINTS = '/sui.rpc.v2.SubscriptionService/SubscribeCheckpoints';

/** Sui makes about four checkpoints a second, so this much silence means a dead connection. */
const STREAM_SILENCE_TIMEOUT_MS = 30_000;

export interface SuiNormalizedBalanceChange {
  readonly address: string;
  readonly coinType: string;
  readonly amount: string;
}

export interface SuiNormalizedEvent {
  readonly eventType: string;
  readonly parsedJson?: Record<string, unknown>;
}

export interface SuiNormalizedFailedMoveCall {
  readonly packageId: string;
  readonly module: string;
  readonly functionName: string;
  readonly coinType?: string;
  readonly digestHex?: string;
}

export interface SuiNormalizedTransaction {
  readonly digest: string;
  readonly sender?: string;
  readonly succeeded: boolean;
  readonly errorMessage?: string;
  readonly failedMoveCalls?: readonly SuiNormalizedFailedMoveCall[];
  readonly balanceChanges: readonly SuiNormalizedBalanceChange[];
  readonly events: readonly SuiNormalizedEvent[];
}

export interface SuiNormalizedCheckpoint {
  readonly sequenceNumber: bigint;
  readonly digest: string;
  readonly previousDigest: string;
  readonly time: Date;
  readonly transactions: readonly SuiNormalizedTransaction[];
}

export interface SuiCheckpointClient {
  /** Asks the next provider when one is below `atLeast`. */
  getLatestCheckpointHeight(atLeast?: bigint): Promise<bigint>;
  getCheckpoint(sequenceNumber: bigint): Promise<SuiNormalizedCheckpoint | null>;
  subscribeCheckpoints?(
    signal: AbortSignal,
    onCheckpoint: (checkpoint: SuiNormalizedCheckpoint) => Promise<void>,
  ): Promise<void>;
  close?(): void;
}

interface ProtoValueLike {
  readonly kind?:
    | { readonly oneofKind: 'nullValue' }
    | { readonly oneofKind: 'numberValue'; readonly numberValue: number }
    | { readonly oneofKind: 'stringValue'; readonly stringValue: string }
    | { readonly oneofKind: 'boolValue'; readonly boolValue: boolean }
    | {
        readonly oneofKind: 'structValue';
        readonly structValue: { readonly fields: Record<string, ProtoValueLike> };
      }
    | {
        readonly oneofKind: 'listValue';
        readonly listValue: { readonly values: readonly ProtoValueLike[] };
      }
    | { readonly oneofKind: undefined };
}

function decodeProtoValue(val: ProtoValueLike | undefined): unknown {
  const kind = val?.kind;
  if (kind === undefined) return undefined;
  switch (kind.oneofKind) {
    case 'nullValue':
      return null;
    case 'numberValue':
      return kind.numberValue;
    case 'stringValue':
      return kind.stringValue;
    case 'boolValue':
      return kind.boolValue;
    case 'listValue':
      return kind.listValue.values.map((v) => decodeProtoValue(v));
    case 'structValue': {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(kind.structValue.fields)) {
        out[k] = decodeProtoValue(v);
      }
      return out;
    }
    default:
      return undefined;
  }
}

function normalizeProtoTimestamp(
  ts: { readonly seconds?: bigint; readonly nanos?: number } | undefined,
): Date {
  if (ts === undefined || ts.seconds === undefined) return new Date();
  const ms = Number(ts.seconds) * 1000 + Math.floor((ts.nanos ?? 0) / 1_000_000);
  return new Date(ms);
}

function formatProtoExecutionError(
  err: GrpcTypes.ExecutionError | undefined,
): string | undefined {
  if (err === undefined) return undefined;
  const parts: string[] = [];
  if (err.errorDetails.oneofKind === 'abort') {
    const abort = err.errorDetails.abort;
    const loc = abort.location;
    const mod = loc?.module ?? '';
    const code = abort.abortCode !== undefined ? abort.abortCode.toString(10) : '';
    parts.push(`MoveAbort(${mod}, ${code})`);
  }
  if (err.description !== undefined && err.description.length > 0) {
    parts.push(err.description);
  }
  return parts.length > 0 ? parts.join(': ') : undefined;
}

function decodePureDigestHex(pure: Uint8Array | undefined): string | undefined {
  if (pure === undefined) return undefined;
  if (pure.length === 33 && pure[0] === 32) {
    return Buffer.from(pure.subarray(1, 33)).toString('hex');
  }
  if (pure.length === 32) {
    return Buffer.from(pure).toString('hex');
  }
  return undefined;
}

function extractFailedMoveCalls(
  tx: GrpcTypes.ExecutedTransaction,
): SuiNormalizedFailedMoveCall[] {
  const kindData = tx.transaction?.kind?.data;
  if (kindData?.oneofKind !== 'programmableTransaction') {
    return [];
  }
  const ptb = kindData.programmableTransaction;
  const out: SuiNormalizedFailedMoveCall[] = [];
  for (const cmd of ptb.commands) {
    if (cmd.command.oneofKind !== 'moveCall') continue;
    const mc = cmd.command.moveCall;
    if (mc.package === undefined || mc.module === undefined || mc.function === undefined) {
      continue;
    }
    const coinType = mc.typeArguments[0];
    let digestHex: string | undefined;
    for (const arg of mc.arguments) {
      if (arg.input === undefined) continue;
      const input = ptb.inputs[arg.input];
      const decoded = decodePureDigestHex(input?.pure);
      if (decoded !== undefined) {
        digestHex = decoded;
        break;
      }
    }
    out.push({
      packageId: mc.package,
      module: mc.module,
      functionName: mc.function,
      ...(coinType !== undefined ? { coinType } : {}),
      ...(digestHex !== undefined ? { digestHex } : {}),
    });
  }
  return out;
}

export function normalizeSuiCheckpointProto(
  cp: GrpcTypes.Checkpoint,
): SuiNormalizedCheckpoint | null {
  if (cp.sequenceNumber === undefined || cp.digest === undefined) return null;

  const transactions: SuiNormalizedTransaction[] = [];
  for (const tx of cp.transactions) {
    if (tx.digest === undefined) continue;
    const succeeded = tx.effects?.status?.success === true;
    const sender = tx.transaction?.sender;
    const errorMessage = !succeeded
      ? formatProtoExecutionError(tx.effects?.status?.error)
      : undefined;
    const failedMoveCalls = !succeeded ? extractFailedMoveCalls(tx) : undefined;

    const balanceChanges: SuiNormalizedBalanceChange[] = [];
    for (const bc of tx.balanceChanges) {
      if (bc.address !== undefined && bc.coinType !== undefined && bc.amount !== undefined) {
        balanceChanges.push({
          address: bc.address,
          coinType: bc.coinType,
          amount: bc.amount,
        });
      }
    }

    const events: SuiNormalizedEvent[] = [];
    for (const ev of tx.events?.events ?? []) {
      if (ev.eventType === undefined) continue;
      const decoded = decodeProtoValue(ev.json);
      const parsedJson =
        typeof decoded === 'object' && decoded !== null && !Array.isArray(decoded)
          ? (decoded as Record<string, unknown>)
          : undefined;
      events.push({
        eventType: ev.eventType,
        ...(parsedJson !== undefined ? { parsedJson } : {}),
      });
    }

    transactions.push({
      digest: tx.digest,
      ...(sender !== undefined ? { sender } : {}),
      succeeded,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
      ...(failedMoveCalls !== undefined && failedMoveCalls.length > 0 ? { failedMoveCalls } : {}),
      balanceChanges,
      events,
    });
  }

  return {
    sequenceNumber: cp.sequenceNumber,
    digest: cp.digest,
    previousDigest: cp.summary?.previousDigest ?? '',
    time: normalizeProtoTimestamp(cp.summary?.timestamp),
    transactions,
  };
}

function isOutOfRangeError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /NOT_FOUND|OUT_OF_RANGE|BELOW_EARLIEST_AVAILABLE|pruned|gRPC status (5|11):/i.test(msg);
}

/**
 * Native Node 26 HTTP/2 `application/grpc` pool client for Sui gRPC v2 (`D-91`, `MON-09`):
 * - Uses native HTTP/2 (`content-type: application/grpc`), which works on ALL Sui gRPC endpoints
 *   including `fullnode.mainnet.sui.io:443`, `sui-grpc.publicnode.com:443`, `archive.mainnet.sui.io:443`,
 *   and dedicated full nodes (unlike `GrpcWebFetchTransport`, which fails on native-only endpoints
 *   such as PublicNode).
 * - Reuses persistent multiplexed HTTP/2 sessions per provider so concurrent checkpoint catch-up
 *   streams share one TCP/TLS connection (25-35+ cp/sec vs Sui's ~3.5 cp/sec production rate).
 * - Uses minimal `readMask` on both unary `GetCheckpoint` and `SubscribeCheckpoints` streaming,
 *   fails over to `archive` providers on pruned checkpoints, and rotates across healthy providers
 *   for live checkpoint subscriptions.
 */
export class SuiGrpcPoolClient implements SuiCheckpointClient {
  private readonly pool: RpcProviderPool;
  private readonly channels = new GrpcChannels();

  constructor(pool: RpcProviderPool) {
    this.pool = pool;
  }

  close(): void {
    this.channels.close();
  }

  async getLatestCheckpointHeight(atLeast = 0n): Promise<bigint> {
    const reqBytes = GrpcTypes.GetServiceInfoRequest.toBinary(
      GrpcTypes.GetServiceInfoRequest.create({}),
    );
    const { value } = await this.pool.read<bigint>(
      'sui.grpc.getServiceInfo',
      {
        methodClass: 'head',
        requireTransport: 'grpc',
        isInconclusive: (height) => (height as bigint) < atLeast,
      },
      async (provider, signal) => {
        const resBytes = await this.channels.unary(provider, PATH_GET_SERVICE_INFO, reqBytes, signal);
        const resp = GrpcTypes.GetServiceInfoResponse.fromBinary(resBytes);
        if (resp.checkpointHeight === undefined) {
          throw new Error('Sui gRPC GetServiceInfo returned undefined checkpointHeight');
        }
        return resp.checkpointHeight;
      },
    );
    return value;
  }

  async getCheckpoint(sequenceNumber: bigint): Promise<SuiNormalizedCheckpoint | null> {
    const reqBytes = GrpcTypes.GetCheckpointRequest.toBinary(
      GrpcTypes.GetCheckpointRequest.create({
        checkpointId: { oneofKind: 'sequenceNumber', sequenceNumber },
        readMask: { paths: [...SUI_MONITOR_CHECKPOINT_READ_MASK] },
      }),
    );

    const fetchWithRequirement = async (
      requireArchive: boolean,
    ): Promise<SuiNormalizedCheckpoint | null> => {
      const { value } = await this.pool.read<SuiNormalizedCheckpoint | null>(
        'sui.grpc.getCheckpoint',
        { methodClass: 'block', requireArchive, requireTransport: 'grpc' },
        async (provider, signal) => {
          const resBytes = await this.channels.unary(provider, PATH_GET_CHECKPOINT, reqBytes, signal);
          const resp = GrpcTypes.GetCheckpointResponse.fromBinary(resBytes);
          if (resp.checkpoint === undefined) return null;
          return normalizeSuiCheckpointProto(resp.checkpoint);
        },
      );
      return value;
    };

    try {
      return await fetchWithRequirement(false);
    } catch (err) {
      if (isOutOfRangeError(err) && this.pool.providers.some((p) => p.capabilities.archive)) {
        return fetchWithRequirement(true);
      }
      throw err;
    }
  }

  async subscribeCheckpoints(
    signal: AbortSignal,
    onCheckpoint: (checkpoint: SuiNormalizedCheckpoint) => Promise<void>,
  ): Promise<void> {
    const reqBytes = GrpcTypes.SubscribeCheckpointsRequest.toBinary(
      GrpcTypes.SubscribeCheckpointsRequest.create({
        readMask: { paths: [...SUI_MONITOR_CHECKPOINT_READ_MASK] },
      }),
    );

    await this.pool.stream('grpc', signal, async (provider) => {
      const stream = this.channels.openStream(provider, PATH_SUBSCRIBE_CHECKPOINTS, {
        signal,
        silenceTimeoutMs: STREAM_SILENCE_TIMEOUT_MS,
        async onMessage(message) {
          const { checkpoint } = GrpcTypes.SubscribeCheckpointsResponse.fromBinary(message);
          const normalized = checkpoint && normalizeSuiCheckpointProto(checkpoint);
          if (normalized) await onCheckpoint(normalized);
        },
      });
      stream.send(reqBytes);
      stream.end();
      await stream.done;
    });
  }
}
