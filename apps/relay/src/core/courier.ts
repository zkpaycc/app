import type { TransactionReader } from '@app/chain';
import { WebhookBodyTooLargeError, renderEvent, withTimeLimit } from '@app/domain';
import { SsrfHttpError, SsrfSafeClient } from '@app/http';
import { SigningService, hashWebhookBody } from '@app/signing';
import type { DataSource } from 'typeorm';
import {
  giveBackDelivery,
  takeDelivery,
  type SentEvent,
  type TakenDelivery,
} from './delivery-store.js';
import { EventVerifier } from './event-verifier.js';
import type { Lane } from './lanes.js';
import {
  recordAttempt,
  recordUnsendable,
  recordVerificationDeferred,
  type Attempt,
} from './record-attempt.js';
import {
  DEFAULT_HTTP_TIMEOUT_MS,
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_VERIFY_TIMEOUT_MS,
} from './retry-policy.js';

const SIGNATURE_TIMEOUT_MS = 3_000;

export interface CourierOptions {
  readonly dataSource: DataSource;
  readonly signing: SigningService;
  readonly allowLocalhost: boolean;
  readonly transactionReader?: TransactionReader | undefined;
  readonly maxAttempts?: number | undefined;
  readonly httpTimeoutMs?: number | undefined;
  readonly verifyTimeoutMs?: number | undefined;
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
  private readonly verifier: EventVerifier | undefined;
  private readonly maxAttempts: number;
  private readonly stopping = new AbortController();

  constructor(private readonly options: CourierOptions) {
    this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    this.client = new SsrfSafeClient({
      allowLocalhost: options.allowLocalhost,
      limits: { totalMs: options.httpTimeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS },
    });
    this.verifier =
      options.transactionReader === undefined
        ? undefined
        : new EventVerifier({
            transactionReader: options.transactionReader,
            timeoutMs: options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS,
          });
  }

  async deliverNext(lane: Lane, receiver: string): Promise<void> {
    const delivery = await takeDelivery(
      this.options.dataSource.manager,
      lane,
      receiver,
      this.maxAttempts,
    );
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

    if (this.verifier !== undefined) {
      const verifyStartedAt = performance.now();
      const verified = await this.verifier.verify(delivery.event, this.stopping.signal);
      const verifyDurationMs = Math.round(performance.now() - verifyStartedAt);
      if (verified.status === 'invalid') {
        await recordUnsendable(
          dataSource,
          delivery,
          `onchain_invalid:${verified.reason}`,
          verifyDurationMs,
        );
        return;
      }
      if (verified.status === 'unavailable') {
        if (this.stopping.signal.aborted) {
          await giveBackDelivery(dataSource.manager, delivery);
          return;
        }
        await recordVerificationDeferred(
          dataSource,
          delivery,
          `onchain_unavailable:${verified.reason}`,
          verifyDurationMs,
        );
        return;
      }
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
    const signatures = await withTimeLimit(SIGNATURE_TIMEOUT_MS, () =>
      this.options.signing.signWebhook({
        id: event.id,
        timestamp,
        bodyHash: hashWebhookBody(body),
      }),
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
      if (this.stopping.signal.aborted) return { statusCode: null, error: 'aborted' };
      return { statusCode: null, error: 'network_error' };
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
