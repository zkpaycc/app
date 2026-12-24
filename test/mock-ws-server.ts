import { createHash } from 'node:crypto';
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { Duplex } from 'node:stream';

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  if (payload.length < 65536) {
    const header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
    return Buffer.concat([header, payload]);
  }
  const header = Buffer.alloc(10);
  header[0] = 0x81;
  header[1] = 127;
  header.writeBigUInt64BE(BigInt(payload.length), 2);
  return Buffer.concat([header, payload]);
}

function decodeWsClientFrame(buf: Buffer): string | null {
  if (buf.length < 6) return null;
  const opcode = (buf[0] ?? 0) & 0x0f;
  if (opcode !== 0x01) return null;
  const secondByte = buf[1] ?? 0;
  const masked = (secondByte & 0x80) !== 0;
  let len = secondByte & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 8) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 14) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  if (!masked || len === 0 || buf.length < offset + 4 + len) return null;
  const mask = buf.subarray(offset, offset + 4);
  const data = Buffer.alloc(len);
  for (let i = 0; i < len; i += 1) {
    data[i] = (buf[offset + 4 + i] ?? 0) ^ (mask[i % 4] ?? 0);
  }
  return data.toString('utf8');
}

export async function startMockWsServer(
  onMessage: (text: string, send: (msg: string) => void, close: () => void) => void,
): Promise<{
  readonly url: string;
  /** The headers of every connection so far. */
  readonly handshakes: readonly IncomingHttpHeaders[];
  readonly close: () => Promise<void>;
}> {
  const handshakes: IncomingHttpHeaders[] = [];
  const sockets = new Set<Duplex>();
  const server: Server = createServer();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    handshakes.push(req.headers);
    socket.on('close', () => {
      sockets.delete(socket);
    });
    const rawKey = req.headers['sec-websocket-key'];
    const key = typeof rawKey === 'string' ? rawKey : '';
    const accept = createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );
    socket.on('data', (chunk: Buffer) => {
      const decoded = decodeWsClientFrame(chunk);
      if (decoded !== null) {
        onMessage(
          decoded,
          (reply) => {
            if (!socket.destroyed) socket.write(encodeWsTextFrame(reply));
          },
          () => {
            socket.end();
          },
        );
      }
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
  return {
    url: `ws://127.0.0.1:${String(port)}`,
    handshakes,
    close: async () => {
      for (const s of sockets) s.destroy();
      await new Promise<void>((resolve) => {
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
