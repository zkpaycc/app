import { gunzipSync } from 'node:zlib';

const HEADER_BYTES = 5;

export function encodeFrame(message: Uint8Array): Buffer {
  const frame = Buffer.allocUnsafe(HEADER_BYTES + message.byteLength);
  frame.writeUInt8(0, 0);
  frame.writeUInt32BE(message.byteLength, 1);
  frame.set(message, HEADER_BYTES);
  return frame;
}

/** Cuts a byte stream back into the messages it carries, however the chunks split them. */
export class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private needed = HEADER_BYTES;

  /** True when the bytes so far end in the middle of a message. */
  get isMidMessage(): boolean {
    return this.buffered > 0;
  }

  *push(chunk: Buffer, encoding: string): Generator<Uint8Array> {
    this.chunks.push(chunk);
    this.buffered += chunk.length;

    if (this.buffered < this.needed) return;

    let bytes = Buffer.concat(this.chunks);
    this.needed = HEADER_BYTES;
    while (bytes.length >= this.needed) {
      const end = HEADER_BYTES + bytes.readUInt32BE(1);
      if (bytes.length < end) {
        this.needed = end;
        break;
      }
      yield decodeMessage(bytes.readUInt8(0), bytes.subarray(HEADER_BYTES, end), encoding);
      bytes = bytes.subarray(end);
    }
    this.chunks = [bytes];
    this.buffered = bytes.length;
  }
}

function decodeMessage(compressed: number, body: Buffer, encoding: string): Uint8Array {
  if (compressed === 0) return body;
  if (compressed === 1 && encoding === 'gzip') return gunzipSync(body);
  throw new Error(`Unsupported gRPC compression (flag ${String(compressed)}, ${encoding})`);
}
