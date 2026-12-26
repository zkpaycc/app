import { WebhookBodyTooLargeError, renderEvent, withTimeLimit } from '@app/domain';
import { SsrfHttpError, SsrfSafeClient, type WebhookUrlOptions } from '@app/http';
import { SigningService } from '@app/signing';
import type { DataSource } from 'typeorm';
import { keccak256 } from 'viem';
import {
  giveBackDelivery,
  takeDelivery,
  type SentEvent,
  type TakenDelivery,
} from './delivery-store.js';
import type { Lane } from './lanes.js';
import { recordAttempt, recordUnsendable, type Attempt } from './record-attempt.js';

const SIGNATURE_TIMEOUT_MS = 3_000;

export interface CourierOptions extends WebhookUrlOptions {
  readonly dataSource: DataSource;
  readonly signing: SigningService;
}

interface SignedWebhook {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  readonly signerAddress: string | null;
}

export class SignatureError extends Error {
  override readonly name = 'SignatureError';
}

export class Courier {
  private readonly client: SsrfSafeClient;
  private readonly stopping = new AbortController();

  constructor(private readonly options: CourierOptions) {
    const { allowHttpLocalhost, nodeEnv } = options;
    this.client = new SsrfSafeClient({ allowHttpLocalhost, nodeEnv });
  }

  async deliverNext(lane: Lane, receiver: string): Promise<void> {
    const delivery = await takeDelivery(this.options.dataSource.manager, lane, receiver);
    if (delivery !== null) await this.deliver(delivery);
  }

  cutOff(): void {
    this.stopping.abort();
  }

  close(): void {
    this.client.close();
  }

  private async deliver(delivery: TakenDelivery): Promise<void> {
    const { dataSource } = this.options;
    const body = renderBody(delivery.event);
    if (body === null) {
      await recordUnsendable(dataSource, delivery, 'body_too_large');
      return;
    }
    let webhook: SignedWebhook;
    try {
      webhook = await this.sign(delivery, body);
    } catch (error) {
      await giveBackDelivery(dataSource.manager, delivery);
      throw new SignatureError('Could not sign a webhook', { cause: error });
    }
    const attempt = await this.post(webhook);
    if (attempt.error === 'aborted') await giveBackDelivery(dataSource.manager, delivery);
    else await recordAttempt(dataSource, delivery, attempt);
  }

  private async sign({ event, url }: TakenDelivery, body: Uint8Array): Promise<SignedWebhook> {
    const timestamp = BigInt(Math.floor(Date.now() / 1_000));
    const signatures = await withTimeLimit(
      this.options.signing.signWebhook({ id: event.id, timestamp, bodyHash: keccak256(body) }),
      SIGNATURE_TIMEOUT_MS,
    );
    return {
      url,
      body,
      headers: {
        'content-type': 'application/json',
        'user-agent': 'zkpay-webhooks/2',
        'webhook-id': event.id,
        'webhook-timestamp': timestamp.toString(),
        'webhook-signature': SigningService.formatWebhookSignatureHeader(signatures),
      },
      signerAddress: signatures[0]?.signer ?? null,
    };
  }

  private async post({ signerAddress, ...message }: SignedWebhook): Promise<Attempt> {
    const startedAt = performance.now();
    const answer = await this.readAnswer(message);
    return { ...answer, signerAddress, durationMs: Math.round(performance.now() - startedAt) };
  }

  private async readAnswer(
    message: Omit<SignedWebhook, 'signerAddress'>,
  ): Promise<Pick<Attempt, 'statusCode' | 'error'>> {
    try {
      const { statusCode } = await this.client.post({ ...message, signal: this.stopping.signal });
      const isTaken = statusCode >= 200 && statusCode < 300;
      return { statusCode, error: isTaken ? null : `http_${String(statusCode)}` };
    } catch (error) {
      if (error instanceof SsrfHttpError) return { statusCode: null, error: error.code };
      throw error;
    }
  }
}

function renderBody(event: SentEvent): Uint8Array | null {
  try {
    return renderEvent(event);
  } catch (error) {
    if (error instanceof WebhookBodyTooLargeError) return null;
    throw error;
  }
}
