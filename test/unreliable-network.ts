import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import { setTimeout as wait } from 'node:timers/promises';

interface Link {
  readonly sockets: readonly Socket[];
  isForgotten: boolean;
}

export class UnreliableNetwork {
  private replyDelayMs = 0;
  private lastByteDelayMs = 0;
  private isDown = false;
  private readonly links = new Set<Link>();
  private readonly server: Server;

  private constructor(port: number, host: string) {
    this.server = createServer((client) => {
      if (this.isDown) {
        client.destroy();
        return;
      }
      const upstream = connect(port, host);
      const link: Link = { sockets: [client, upstream], isForgotten: false };
      this.links.add(link);
      this.forward(client, upstream, link, (chunk) => {
        upstream.write(chunk);
      });
      this.forward(upstream, client, link, this.replyTo(client));
    });
  }

  static async before(url: string): Promise<{ network: UnreliableNetwork; url: string }> {
    const target = new URL(url);
    const network = new UnreliableNetwork(Number(target.port), target.hostname);
    await new Promise<void>((resolve) => network.server.listen(0, '127.0.0.1', resolve));
    target.port = String((network.server.address() as AddressInfo).port);
    return { network, url: target.toString() };
  }

  forgetConnections(): void {
    for (const link of this.links) link.isForgotten = true;
  }

  delayReplies(ms: number): void {
    this.replyDelayMs = ms;
  }

  delayLastByteOfReplies(ms: number): void {
    this.lastByteDelayMs = ms;
  }

  goDown(): void {
    this.isDown = true;
    for (const link of this.links) for (const socket of link.sockets) socket.destroy();
  }

  comeUp(): void {
    this.isDown = false;
  }

  async close(): Promise<void> {
    this.goDown();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private replyTo(client: Socket): (chunk: Buffer) => void {
    let sent = Promise.resolve();
    const send = async (chunk: Buffer, delayMs: number): Promise<void> => {
      if (delayMs > 0) await wait(delayMs);
      client.write(chunk);
    };
    return (chunk) => {
      const arrivesAt = Date.now() + this.replyDelayMs;
      sent = sent.then(async () => {
        await send(chunk.subarray(0, -1), arrivesAt - Date.now());
        await send(chunk.subarray(-1), this.lastByteDelayMs);
      });
    };
  }

  private forward(from: Socket, to: Socket, link: Link, send: (chunk: Buffer) => void): void {
    from.on('data', (chunk: Buffer) => {
      if (!link.isForgotten) send(chunk);
    });
    from.on('error', () => {});
    from.on('close', () => to.destroy());
  }
}
