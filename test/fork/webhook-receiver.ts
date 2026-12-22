import { createServer, type Server } from 'node:http';
import { verifyWebhook, type VerifiedWebhook } from '@zkpay/sdk/webhooks';
import type { Address } from 'viem';

function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex.replace(/^0x/i, ''), 'hex'));
}

export interface RejectedWebhookDelivery {
  readonly rawBody: string;
  readonly error: unknown;
}

/**
 * Real HTTP webhook receiver that cryptographically verifies every delivery with `@zkpay/sdk/webhooks`
 * `verifyWebhook(rawBody, headers, opts)` using the operator's pinned signer address, expected payment
 * IDs, and pinned merchant destination bytes (`TEST-02`, `WH-03`, `SDK-10`).
 */
export class VerifiedWebhookReceiver {
  private readonly signerAddress: Address;
  private readonly expectedPaymentIds = new Set<string>();
  private readonly pinnedEvmDestinations: Uint8Array[] = [];
  private server: Server | undefined;
  private boundUrl = '';

  readonly accepted: VerifiedWebhook[] = [];
  readonly rejected: RejectedWebhookDelivery[] = [];

  constructor(options: { readonly signerAddress: Address }) {
    this.signerAddress = options.signerAddress;
  }

  get url(): string {
    return this.boundUrl;
  }

  expectPayment(paymentId: string, destinationAddress: Address): void {
    this.expectedPaymentIds.add(paymentId);
    const destBytes = hexToBytes(destinationAddress);
    const alreadyPinned = this.pinnedEvmDestinations.some(
      (existing) =>
        existing.length === destBytes.length &&
        existing.every((b, idx) => b === destBytes[idx]),
    );
    if (!alreadyPinned) {
      this.pinnedEvmDestinations.push(destBytes);
    }
  }

  reset(): void {
    this.expectedPaymentIds.clear();
    this.pinnedEvmDestinations.length = 0;
    this.accepted.length = 0;
    this.rejected.length = 0;
  }

  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => {
        chunks.push(c);
      });
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks);
        void verifyWebhook(rawBody, req.headers, {
          expectedPaymentId: (id) => this.expectedPaymentIds.has(id),
          pinnedDestinations: { eip155: this.pinnedEvmDestinations },
          signers: [this.signerAddress],
        })
          .then((verified) => {
            this.accepted.push(verified);
            res.statusCode = 204;
            res.end();
          })
          .catch((err: unknown) => {
            this.rejected.push({ rawBody: rawBody.toString('utf8'), error: err });
            res.statusCode = 400;
            res.end('invalid webhook');
          });
      });
    });

    await new Promise<void>((resolve) => {
      this.server?.listen(0, '127.0.0.1', () => {
        resolve();
      });
    });
    const addr = this.server.address();
    const port = typeof addr === 'object' && addr !== null ? addr.port : 0;
    this.boundUrl = `http://127.0.0.1:${String(port)}/webhooks`;
    return this.boundUrl;
  }

  async stop(): Promise<void> {
    if (this.server !== undefined) {
      await new Promise<void>((resolve) => {
        this.server?.close(() => {
          resolve();
        });
      });
      this.server = undefined;
    }
  }

  eventsForPayment(paymentId: string): readonly VerifiedWebhook[] {
    return this.accepted.filter((w) => w.event.data.payment?.id === paymentId);
  }

  eventTypesForPayment(paymentId: string): string[] {
    return this.eventsForPayment(paymentId).map((w) => w.event.type);
  }

  async waitForEvent(
    type: string,
    paymentId?: string,
    timeoutMs = 10_000,
  ): Promise<VerifiedWebhook> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const found = this.accepted.find(
        (w) =>
          w.event.type === type &&
          (paymentId === undefined || w.event.data.payment?.id === paymentId),
      );
      if (found !== undefined) {
        return found;
      }
      if (this.rejected.length > 0) {
        const first = this.rejected[0];
        throw new Error(
          `Webhook receiver rejected delivery while waiting for ${type}: ${
            first?.error instanceof Error ? first.error.message : String(first?.error)
          }`,
        );
      }
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 40);
      });
    }
    const seen = this.accepted.map((w) => `${w.event.type}(${w.event.data.payment?.id ?? ''})`);
    throw new Error(
      `Timed out waiting for verified webhook "${type}"${
        paymentId !== undefined ? ` for ${paymentId}` : ''
      }. Accepted so far: [${seen.join(', ')}]`,
    );
  }
}
