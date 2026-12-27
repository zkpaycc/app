import { once } from 'node:events';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { buffer } from 'node:stream/consumers';
import { verifyWebhook, type VerifiedWebhook } from '@zkpay/sdk/webhooks';
import { hexToBytes, type Address } from 'viem';
import { expect } from 'vitest';
import { eventually } from '../eventually.js';

type WebhookEvent = VerifiedWebhook['event'];

export class VerifiedWebhookReceiver {
  readonly rejected: { readonly body: string; readonly error: unknown }[] = [];
  private readonly accepted: WebhookEvent[] = [];
  private readonly destinations = new Map<string, Address>();
  private readonly server = createServer((request, response) => {
    void this.receive(request).then((status) => response.writeHead(status).end());
  });

  constructor(private readonly signer: Address) {}

  get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}/webhooks`;
  }

  async start(): Promise<void> {
    await once(this.server.listen(0, '127.0.0.1'), 'listening');
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  expectPayment(paymentId: string, destination: Address): void {
    this.destinations.set(paymentId, destination);
  }

  /** By their `sequence`, because webhooks can arrive in any order. */
  eventsOf(paymentId: string): WebhookEvent[] {
    return this.accepted
      .flatMap((event) => {
        const { payment } = event.data;
        return payment?.id === paymentId ? [{ event, sequence: payment.sequence }] : [];
      })
      .toSorted((a, b) => a.sequence - b.sequence)
      .map(({ event }) => event);
  }

  async waitForEvent(type: string, paymentId: string): Promise<void> {
    await eventually(() => {
      expect(this.rejected).toEqual([]);
      expect(this.eventsOf(paymentId).map((event) => event.type)).toContain(type);
    });
  }

  private async receive(request: IncomingMessage): Promise<number> {
    const body = await buffer(request);
    if (request.headers['x-zkpay-probe'] === '1') return 204;
    const destinations = [...this.destinations.values()];
    try {
      const { event } = await verifyWebhook(body, request.headers, {
        isMyPayment: (id) => this.destinations.has(id),
        pinnedDestinations: { eip155: destinations.map((address) => hexToBytes(address)) },
        signers: [this.signer],
      });
      this.accepted.push(event);
      return 204;
    } catch (error) {
      this.rejected.push({ body: body.toString(), error });
      return 400;
    }
  }
}
