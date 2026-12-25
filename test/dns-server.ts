import { createSocket, type RemoteInfo, type Socket } from 'node:dgram';

const QUERY_TYPES = { 1: 'A', 28: 'AAAA' } as const;
const HEADER_BYTES = 12;
const NO_SUCH_NAME = 0x8183;
const ANSWERED = 0x8180;

/** The bytes of an address, `none` for a name without one, or `silent` for no answer at all. */
export type DnsAnswer = readonly number[] | 'none' | 'silent';
export type DnsZone = Readonly<Record<string, Partial<Record<'A' | 'AAAA', DnsAnswer>>>>;

export interface LocalDnsServer {
  readonly address: string;
  close(): Promise<void>;
}

export async function startDnsServer(zone: DnsZone): Promise<LocalDnsServer> {
  const socket = createSocket('udp4', (query, client) => {
    reply(socket, zone, query, client);
  });
  await new Promise<void>((resolve) => {
    socket.bind(0, '127.0.0.1', resolve);
  });
  return {
    address: `127.0.0.1:${String(socket.address().port)}`,
    close: () =>
      new Promise((resolve) => {
        socket.close(resolve);
      }),
  };
}

function reply(socket: Socket, zone: DnsZone, query: Buffer, client: RemoteInfo): void {
  const { name, type, questionEnd } = readQuestion(query);
  const host = zone[name];
  const answer = host?.[QUERY_TYPES[type as keyof typeof QUERY_TYPES]] ?? 'none';
  if (answer === 'silent') return;
  const address = answer === 'none' ? [] : answer;

  const header = Buffer.alloc(HEADER_BYTES);
  query.copy(header, 0, 0, 2);
  header.writeUInt16BE(host === undefined ? NO_SUCH_NAME : ANSWERED, 2);
  header.writeUInt16BE(1, 4);
  header.writeUInt16BE(address.length === 0 ? 0 : 1, 6);
  const record =
    address.length === 0
      ? []
      : [0xc0, HEADER_BYTES, 0, type, 0, 1, 0, 0, 0, 60, 0, address.length, ...address];
  socket.send(
    Buffer.concat([header, query.subarray(HEADER_BYTES, questionEnd), Buffer.from(record)]),
    client.port,
    client.address,
  );
}

function readQuestion(query: Buffer): { name: string; type: number; questionEnd: number } {
  const labels: string[] = [];
  let position = HEADER_BYTES;
  for (let length = query.readUInt8(position); length > 0; length = query.readUInt8(position)) {
    labels.push(query.toString('ascii', position + 1, position + 1 + length));
    position += length + 1;
  }
  return {
    name: labels.join('.').toLowerCase(),
    type: query.readUInt16BE(position + 1),
    questionEnd: position + 5,
  };
}
