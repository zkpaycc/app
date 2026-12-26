import http2, {
  type ClientHttp2Session,
  type ClientHttp2Stream,
  type IncomingHttpHeaders,
} from 'node:http2';
import { cleanForeignText } from '@app/domain';
import type { ProviderEntry } from '../rpc-config.js';
import { RateLimitedError, parseRetryAfterMs } from '../rpc-errors.js';
import { FrameReader, encodeFrame } from './frames.js';

/**
 * How much a server may send ahead of what we have read. The HTTP/2 default of 64 KB caps a distant
 * server at a few hundred KB/s, too slow to replay a backlog.
 */
const RECEIVE_WINDOW_BYTES = 4 * 1024 * 1024;

const STATUS_OK = 0;
const STATUS_RESOURCE_EXHAUSTED = 8;

export class GrpcStatusError extends Error {
  override readonly name = 'GrpcStatusError';

  constructor(
    readonly status: number,
    detail: string,
  ) {
    super(`gRPC status ${String(status)}: ${detail}`);
  }
}

export interface GrpcStreamOptions {
  readonly signal: AbortSignal;
  /** Called with one message at a time. The server is held back until it resolves. */
  readonly onMessage: (message: Uint8Array) => Promise<void>;
  /** Fails the stream when the server sends nothing for this long. */
  readonly silenceTimeoutMs?: number;
}

export interface GrpcStream {
  send(message: Uint8Array): void;
  end(): void;
  /** Resolves when the server finishes or the caller aborts, and rejects on any failure. */
  readonly done: Promise<void>;
}

/**
 * gRPC over native HTTP/2, one connection per provider shared by all of its calls. It knows nothing
 * about the messages, so every family that speaks gRPC uses it with its own protobuf types.
 */
export class GrpcChannels {
  private readonly sessions = new Map<string, ClientHttp2Session>();

  async unary(
    provider: ProviderEntry,
    path: string,
    request: Uint8Array,
    signal: AbortSignal,
  ): Promise<Uint8Array> {
    let response: Uint8Array | undefined;
    const session = this.connect(provider);
    const stream = openCall(session, provider, path, {
      signal,
      onMessage(message) {
        response ??= message;
        return Promise.resolve();
      },
    });
    stream.send(request);
    stream.end();
    await stream.done;

    // The connection may be dead without having closed, and the next call would wait on it too.
    if (signal.aborted && response === undefined) this.retire(provider, session);
    signal.throwIfAborted();
    if (response === undefined) throw new Error(`Empty gRPC response on ${path}`);
    return response;
  }

  openStream(provider: ProviderEntry, path: string, options: GrpcStreamOptions): GrpcStream {
    return openCall(this.connect(provider), provider, path, options);
  }

  /** Lets open calls finish; their own signal ends them early. */
  close(): void {
    for (const session of this.sessions.values()) session.close();
    this.sessions.clear();
  }

  private connect(provider: ProviderEntry): ClientHttp2Session {
    const existing = this.sessions.get(provider.name);
    if (existing !== undefined && !existing.destroyed && !existing.closed) return existing;

    const session = http2.connect(provider.url, {
      settings: { initialWindowSize: RECEIVE_WINDOW_BYTES },
    });
    session.on('connect', () => {
      session.setLocalWindowSize(RECEIVE_WINDOW_BYTES);
    });
    session.unref();
    const retire = (): void => {
      this.retire(provider, session);
    };
    session.on('error', retire);
    session.on('close', retire);
    session.on('goaway', retire);
    this.sessions.set(provider.name, session);
    return session;
  }

  /** Lets the calls on this connection finish, and gives the next call a new one. */
  private retire(provider: ProviderEntry, session: ClientHttp2Session): void {
    if (this.sessions.get(provider.name) === session) this.sessions.delete(provider.name);
    session.close();
  }
}

function openCall(
  session: ClientHttp2Session,
  provider: ProviderEntry,
  path: string,
  options: GrpcStreamOptions,
): GrpcStream {
  const stream = session.request({
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/grpc',
    'grpc-accept-encoding': 'gzip,identity',
    te: 'trailers',
    ...provider.headers,
  });
  return {
    send(message) {
      if (stream.writable) stream.write(encodeFrame(message));
    },
    end() {
      stream.end();
    },
    done: receive(stream, provider.name, path, options),
  };
}

async function receive(
  stream: ClientHttp2Stream,
  providerName: string,
  path: string,
  { signal, onMessage, silenceTimeoutMs }: GrpcStreamOptions,
): Promise<void> {
  const cancel = (): void => {
    stream.close(http2.constants.NGHTTP2_CANCEL);
  };
  if (signal.aborted) cancel();
  signal.addEventListener('abort', cancel, { once: true });

  let headers: IncomingHttpHeaders = {};
  let trailers: IncomingHttpHeaders = {};
  // An aborted call is not read any more, but its connection can still fail afterwards.
  stream.on('error', () => undefined);
  stream.on('response', (received) => {
    headers = received;
  });
  stream.on('trailers', (received) => {
    trailers = received;
  });

  const silence = watchSilence(stream, silenceTimeoutMs);
  const reader = new FrameReader();
  let hasMessage = false;
  try {
    for await (const chunk of stream as AsyncIterable<Buffer>) {
      silence.stop();
      for (const message of reader.push(chunk, headers['grpc-encoding']?.toString() ?? 'identity')) {
        if (signal.aborted) return;
        hasMessage = true;
        await onMessage(message);
      }
      silence.start();
    }
    if (signal.aborted) return;
    assertSucceeded(headers, trailers, providerName, path);
    if (reader.isMidMessage) throw new Error(`gRPC message on ${path} was cut off`);
    if (!hasMessage) throw new Error(`Empty gRPC response on ${path}`);
  } catch (err) {
    if (signal.aborted) return;
    if (isPrematureClose(err)) assertSucceeded(headers, trailers, providerName, path);
    throw err;
  } finally {
    silence.stop();
    signal.removeEventListener('abort', cancel);
    cancel();
  }
}

function watchSilence(
  stream: ClientHttp2Stream,
  timeoutMs: number | undefined,
): { start(): void; stop(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = (): void => {
    clearTimeout(timer);
  };
  const start = (): void => {
    if (timeoutMs === undefined) return;
    timer = setTimeout(() => {
      const { session } = stream;
      stream.destroy(new Error(`gRPC stream silent for ${String(timeoutMs)} ms`));
      session?.destroy();
    }, timeoutMs);
    timer.unref();
  };
  start();
  return { start, stop };
}

/** The server ended the call while a message was being handled, so its status may have arrived. */
function isPrematureClose(err: unknown): boolean {
  return err instanceof Error && 'code' in err && err.code === 'ERR_STREAM_PREMATURE_CLOSE';
}

function assertSucceeded(
  headers: IncomingHttpHeaders,
  trailers: IncomingHttpHeaders,
  providerName: string,
  path: string,
): void {
  if (headers[':status'] === undefined) throw new Error(`gRPC call on ${path} got no response`);
  const httpStatus = Number(headers[':status']);
  if (httpStatus === 429) {
    const retryAfter = parseRetryAfterMs(headers['retry-after'] ?? null);
    throw new RateLimitedError(providerName, 'HTTP 429', { retryAfterMs: retryAfter });
  }
  if (httpStatus !== 200) throw new Error(`gRPC HTTP ${String(httpStatus)} on ${path}`);

  const source = trailers['grpc-status'] === undefined ? headers : trailers;
  const status = source['grpc-status'];
  if (status === undefined) throw new Error(`gRPC call on ${path} ended without a gRPC status`);
  if (Number(status) === STATUS_OK) return;

  const detail = cleanForeignText(decodeDetail(source['grpc-message']?.toString()));
  if (Number(status) === STATUS_RESOURCE_EXHAUSTED) throw new RateLimitedError(providerName, detail);
  throw new GrpcStatusError(Number(status), detail);
}

function decodeDetail(raw = 'no detail'): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}
