const HEADER_BYTES = 5;
const DATA = 0;
const TRAILERS = 0x80;

/** What a node sends to a `SuiGrpcClient`, which talks gRPC-Web through `fetch`. */
export function grpcWebAnswer(message: Uint8Array): Response {
  const trailers = Buffer.from('grpc-status: 0\r\n');
  return new Response(Buffer.concat([frame(DATA, message), frame(TRAILERS, trailers)]), {
    headers: { 'content-type': 'application/grpc-web+proto' },
  });
}

function frame(flag: number, payload: Uint8Array): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(flag, 0);
  header.writeUInt32BE(payload.length, 1);
  return Buffer.concat([header, payload]);
}
