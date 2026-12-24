import http2, { type IncomingHttpHeaders, type ServerHttp2Stream } from 'node:http2';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { FrameReader } from '../libs/chain/src/grpc/frames.js';

export type GrpcHandler = (stream: ServerHttp2Stream, headers: IncomingHttpHeaders) => void;

export interface GrpcTestServer {
  readonly url: string;
  handle: GrpcHandler;
  close(): Promise<void>;
}

/** A real HTTP/2 server on localhost for testing gRPC clients. */
export async function startGrpcServer(): Promise<GrpcTestServer> {
  const server = http2.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const started: GrpcTestServer = {
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    handle: (stream) => {
      stream.close();
    },
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          resolve();
        });
      }),
  };
  server.on('stream', (stream: ServerHttp2Stream, headers) => {
    stream.on('error', () => undefined);
    started.handle(stream, headers);
  });
  return started;
}

export function grpcFrame(message: string | Uint8Array, compress = false): Buffer {
  const body = compress ? gzipSync(message) : Buffer.from(message as Uint8Array);
  const header = Buffer.alloc(5);
  header.writeUInt8(compress ? 1 : 0, 0);
  header.writeUInt32BE(body.length, 1);
  return Buffer.concat([header, body]);
}

export function onGrpcMessage(
  stream: ServerHttp2Stream,
  listener: (message: Uint8Array) => void,
): void {
  const reader = new FrameReader();
  stream.on('data', (chunk: Buffer) => {
    for (const message of reader.push(chunk, 'identity')) listener(message);
  });
}

export function startResponse(
  stream: ServerHttp2Stream,
  headers: Record<string, string | number> = {},
): void {
  stream.respond(
    { ':status': 200, 'content-type': 'application/grpc', ...headers },
    { waitForTrailers: true },
  );
}

export function finishResponse(stream: ServerHttp2Stream, status: number, message = ''): void {
  stream.on('wantTrailers', () => {
    stream.sendTrailers({
      'grpc-status': String(status),
      'grpc-message': encodeURIComponent(message),
    });
  });
  stream.end();
}
