import http2, { type ClientHttp2Session } from 'node:http2';
import { gunzipSync } from 'node:zlib';
import { GrpcTypes } from '@mysten/sui/grpc';
import type { ProviderEntry, RpcProviderPool } from '../provider-pool.js';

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

const GRPC_STATUS_OK = 0;
const GRPC_STATUS_NOT_FOUND = 5;
const GRPC_STATUS_OUT_OF_RANGE = 11;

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
  getLatestCheckpointHeight(): Promise<bigint>;
  getCheckpoint(sequenceNumber: bigint): Promise<SuiNormalizedCheckpoint | null>;
  subscribeCheckpoints?(
    signal: AbortSignal,
    onCheckpoint: (checkpoint: SuiNormalizedCheckpoint) => Promise<void>,
  ): Promise<void>;
  close?(): void;
}

class NativeGrpcError extends Error {
  readonly grpcStatus: number;

  constructor(grpcStatus: number, message: string) {
    super(`gRPC status ${String(grpcStatus)}: ${message}`);
    this.name = 'NativeGrpcError';
    this.grpcStatus = grpcStatus;
  }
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

function encodeGrpcFrame(payload: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(5 + payload.byteLength);
  frame[0] = 0; // Uncompressed gRPC frame
  frame.writeUInt32BE(payload.byteLength, 1);
  frame.set(payload, 5);
  return frame;
}

function decodeGrpcMessageBytes(compressedFlag: number, payload: Uint8Array, encoding: string): Uint8Array {
  if (compressedFlag === 0) return payload;
  if (compressedFlag === 1 && encoding === 'gzip') {
    return new Uint8Array(gunzipSync(payload));
  }
  throw new Error(`Unsupported gRPC frame compression flag=${String(compressedFlag)} encoding=${encoding}`);
}

function parseGrpcStatusHeader(raw: string | string[] | undefined): number | undefined {
  if (raw === undefined) return undefined;
  const str = Array.isArray(raw) ? raw[0] : raw;
  if (str === undefined || str.length === 0) return undefined;
  const n = Number.parseInt(str, 10);
  return Number.isInteger(n) ? n : undefined;
}

function decodeGrpcMessageHeader(raw: string | string[] | undefined): string {
  if (raw === undefined) return '';
  const str = Array.isArray(raw) ? raw.join('; ') : raw;
  try {
    return decodeURIComponent(str);
  } catch {
    return str;
  }
}

function isOutOfRangeError(err: unknown): boolean {
  if (err instanceof NativeGrpcError) {
    return err.grpcStatus === GRPC_STATUS_NOT_FOUND || err.grpcStatus === GRPC_STATUS_OUT_OF_RANGE;
  }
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
  private readonly sessions = new Map<string, ClientHttp2Session>();

  constructor(pool: RpcProviderPool) {
    this.pool = pool;
  }

  private getSession(provider: ProviderEntry): ClientHttp2Session {
    const existing = this.sessions.get(provider.name);
    if (existing !== undefined && !existing.destroyed && !existing.closed) {
      return existing;
    }
    const session = http2.connect(provider.url);
    session.unref();
    const evict = (): void => {
      if (this.sessions.get(provider.name) === session) {
        this.sessions.delete(provider.name);
      }
    };
    session.on('error', evict);
    session.on('close', evict);
    session.on('goaway', () => {
      evict();
      if (!session.closed && !session.destroyed) {
        session.close();
      }
    });
    this.sessions.set(provider.name, session);
    return session;
  }

  close(): void {
    for (const session of this.sessions.values()) {
      if (!session.destroyed && !session.closed) {
        session.close();
      }
    }
    this.sessions.clear();
  }

  private async unaryCall(
    provider: ProviderEntry,
    path: string,
    requestBytes: Uint8Array,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    const session = this.getSession(provider);
    return new Promise<Uint8Array>((resolve, reject) => {
      if (signal.aborted) {
        reject(new Error('gRPC unary call aborted'));
        return;
      }

      const stream = session.request({
        ':method': 'POST',
        ':path': path,
        'content-type': 'application/grpc',
        'grpc-accept-encoding': 'gzip,identity',
        te: 'trailers',
        ...(provider.headers ?? {}),
      });

      let settled = false;
      let httpStatus = 200;
      let grpcEncoding = 'identity';
      let headerGrpcStatus: number | undefined;
      let headerGrpcMessage = '';
      let trailerGrpcStatus: number | undefined;
      let trailerGrpcMessage = '';
      const chunks: Buffer[] = [];

      const onAbort = (): void => {
        if (!settled) {
          settled = true;
          stream.close(http2.constants.NGHTTP2_CANCEL);
          reject(new Error('gRPC unary call aborted'));
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = (): void => {
        signal.removeEventListener('abort', onAbort);
      };

      stream.on('response', (headers) => {
        const rawStatus = headers[':status'];
        if (typeof rawStatus === 'number') httpStatus = rawStatus;
        else if (typeof rawStatus === 'string') httpStatus = Number.parseInt(rawStatus, 10);

        const enc = headers['grpc-encoding'];
        if (typeof enc === 'string') grpcEncoding = enc.toLowerCase();

        headerGrpcStatus = parseGrpcStatusHeader(headers['grpc-status']);
        headerGrpcMessage = decodeGrpcMessageHeader(headers['grpc-message']);
      });

      stream.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });

      stream.on('trailers', (trailers) => {
        trailerGrpcStatus = parseGrpcStatusHeader(trailers['grpc-status']);
        trailerGrpcMessage = decodeGrpcMessageHeader(trailers['grpc-message']);
      });

      stream.on('error', (err) => {
        if (!settled) {
          settled = true;
          cleanup();
          reject(err);
        }
      });

      stream.on('end', () => {
        if (settled) return;
        settled = true;
        cleanup();

        if (httpStatus !== 200) {
          reject(new Error(`gRPC HTTP ${String(httpStatus)} on ${path}`));
          return;
        }
        const grpcStatus = trailerGrpcStatus ?? headerGrpcStatus ?? GRPC_STATUS_OK;
        if (grpcStatus !== GRPC_STATUS_OK) {
          const msg = trailerGrpcMessage || headerGrpcMessage || 'unknown gRPC error';
          reject(new NativeGrpcError(grpcStatus, msg));
          return;
        }

        const raw = Buffer.concat(chunks);
        if (raw.length < 5) {
          reject(new Error(`Empty gRPC response frame on ${path}`));
          return;
        }
        const flag = raw[0] ?? 0;
        const msgLen = raw.readUInt32BE(1);
        if (raw.length < 5 + msgLen) {
          reject(new Error(`Truncated gRPC frame on ${path}: expected ${String(msgLen)} bytes`));
          return;
        }
        try {
          resolve(decodeGrpcMessageBytes(flag, raw.subarray(5, 5 + msgLen), grpcEncoding));
        } catch (err) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });

      stream.end(encodeGrpcFrame(requestBytes));
    });
  }

  private async streamCall(
    provider: ProviderEntry,
    path: string,
    requestBytes: Uint8Array,
    signal: AbortSignal,
    onMessage: (payload: Uint8Array) => Promise<void>,
  ): Promise<void> {
    const session = this.getSession(provider);
    return new Promise<void>((resolve, reject) => {
      if (signal.aborted) {
        resolve();
        return;
      }

      const stream = session.request({
        ':method': 'POST',
        ':path': path,
        'content-type': 'application/grpc',
        'grpc-accept-encoding': 'gzip,identity',
        te: 'trailers',
        ...(provider.headers ?? {}),
      });

      let settled = false;
      let httpStatus = 200;
      let grpcEncoding = 'identity';
      let headerGrpcStatus: number | undefined;
      let headerGrpcMessage = '';
      let trailerGrpcStatus: number | undefined;
      let trailerGrpcMessage = '';
      let buffer: Buffer = Buffer.alloc(0);
      let chain: Promise<void> = Promise.resolve();

      const finish = (err?: Error): void => {
        if (settled) return;
        settled = true;
        signal.removeEventListener('abort', onAbort);
        if (err !== undefined) reject(err);
        else resolve();
      };

      const onAbort = (): void => {
        stream.close(http2.constants.NGHTTP2_CANCEL);
        finish();
      };
      signal.addEventListener('abort', onAbort, { once: true });

      stream.on('response', (headers) => {
        const rawStatus = headers[':status'];
        if (typeof rawStatus === 'number') httpStatus = rawStatus;
        else if (typeof rawStatus === 'string') httpStatus = Number.parseInt(rawStatus, 10);

        const enc = headers['grpc-encoding'];
        if (typeof enc === 'string') grpcEncoding = enc.toLowerCase();

        headerGrpcStatus = parseGrpcStatusHeader(headers['grpc-status']);
        headerGrpcMessage = decodeGrpcMessageHeader(headers['grpc-message']);
      });

      stream.on('data', (chunk: Buffer) => {
        if (settled || signal.aborted) return;
        buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);

        // Extract all complete 5-byte length-prefixed gRPC frames in order
        while (buffer.length >= 5) {
          const flag = buffer[0] ?? 0;
          const msgLen = buffer.readUInt32BE(1);
          if (buffer.length < 5 + msgLen) break;

          const frameBytes = Buffer.from(buffer.subarray(5, 5 + msgLen));
          buffer = buffer.subarray(5 + msgLen);

          // Pause HTTP/2 backpressure while downstream processes frame
          stream.pause();
          chain = chain
            .then(async () => {
              if (signal.aborted || settled) return;
              const decoded = decodeGrpcMessageBytes(flag, frameBytes, grpcEncoding);
              await onMessage(decoded);
            })
            .then(() => {
              if (!signal.aborted && !settled) {
                stream.resume();
              }
            })
            .catch((err: unknown) => {
              stream.close(http2.constants.NGHTTP2_CANCEL);
              finish(err instanceof Error ? err : new Error(String(err)));
            });
        }
      });

      stream.on('trailers', (trailers) => {
        trailerGrpcStatus = parseGrpcStatusHeader(trailers['grpc-status']);
        trailerGrpcMessage = decodeGrpcMessageHeader(trailers['grpc-message']);
      });

      stream.on('error', (err) => {
        if (signal.aborted) {
          finish();
          return;
        }
        finish(err);
      });

      stream.on('end', () => {
        void chain.then(() => {
          if (settled || signal.aborted) {
            finish();
            return;
          }
          if (httpStatus !== 200) {
            finish(new Error(`gRPC stream HTTP ${String(httpStatus)} on ${path}`));
            return;
          }
          const grpcStatus = trailerGrpcStatus ?? headerGrpcStatus ?? GRPC_STATUS_OK;
          if (grpcStatus !== GRPC_STATUS_OK) {
            const msg = trailerGrpcMessage || headerGrpcMessage || 'unknown gRPC stream error';
            finish(new NativeGrpcError(grpcStatus, msg));
            return;
          }
          finish();
        });
      });

      stream.end(encodeGrpcFrame(requestBytes));
    });
  }

  async getLatestCheckpointHeight(): Promise<bigint> {
    const reqBytes = GrpcTypes.GetServiceInfoRequest.toBinary(
      GrpcTypes.GetServiceInfoRequest.create({}),
    );
    const { value } = await this.pool.read<bigint>(
      'sui.grpc.getServiceInfo',
      { methodClass: 'head', requireTransport: 'grpc' },
      async (provider, signal) => {
        const resBytes = await this.unaryCall(provider, PATH_GET_SERVICE_INFO, reqBytes, signal);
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
          const resBytes = await this.unaryCall(provider, PATH_GET_CHECKPOINT, reqBytes, signal);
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
    const grpcProviders = this.pool.getProvidersForTransport('grpc');
    if (grpcProviders.length === 0) {
      throw new Error(`No Sui gRPC providers configured for ${this.pool.network}`);
    }
    const reqBytes = GrpcTypes.SubscribeCheckpointsRequest.toBinary(
      GrpcTypes.SubscribeCheckpointsRequest.create({
        readMask: { paths: [...SUI_MONITOR_CHECKPOINT_READ_MASK] },
      }),
    );

    const isAborted = (): boolean => signal.aborted;
    const errors: string[] = [];
    for (const provider of grpcProviders) {
      if (isAborted()) return;
      try {
        await this.streamCall(
          provider,
          PATH_SUBSCRIBE_CHECKPOINTS,
          reqBytes,
          signal,
          async (payload) => {
            const resp = GrpcTypes.SubscribeCheckpointsResponse.fromBinary(payload);
            if (resp.checkpoint === undefined) return;
            const normalized = normalizeSuiCheckpointProto(resp.checkpoint);
            if (normalized !== null) {
              await onCheckpoint(normalized);
            }
          },
        );
        return;
      } catch (err) {
        if (isAborted()) return;
        errors.push(`${provider.name}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (errors.length > 0) {
      throw new Error(`All Sui gRPC stream providers failed: ${errors.join('; ')}`);
    }
  }
}
