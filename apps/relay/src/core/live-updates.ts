import { PaymentEntity, viewPayments } from '@app/db';
import {
  mapConcurrently,
  type PayerPaymentProjection,
  type StructuredLogger,
} from '@app/domain';
import { In, type DataSource } from 'typeorm';
import type { HandedOutEvent } from './hand-out.js';

const MAX_WAITING = 1_000;
const MAX_TRIES = 5;
const AT_ONCE = 20;
const PUSH_TIMEOUT_MS = 3_000;

export interface LiveUpdatesOptions {
  readonly dataSource: DataSource;
  readonly baseUrl: string;
  readonly getToken?: (() => Promise<string>) | undefined;
  readonly logger: StructuredLogger;
}

type LivePaymentView = PayerPaymentProjection & {
  readonly cancel_url: string | null;
  readonly return_on: 'detected' | 'confirmed';
  readonly auto_redirect_seconds: number;
};

type PaymentEvent = HandedOutEvent & { readonly digest: Buffer };

interface Waiting {
  readonly event: PaymentEvent;
  tries: number;
}

type Headers = Readonly<Record<string, string>>;

export class LiveUpdates {
  private readonly waitingByPayment = new Map<string, Waiting>();
  private readonly stopping = new AbortController();

  constructor(private readonly options: LiveUpdatesOptions) {}

  add(events: readonly HandedOutEvent[]): void {
    for (const event of events.filter(isAboutPayment)) {
      this.waitingByPayment.delete(keyOf(event));
      this.waitingByPayment.set(keyOf(event), { event, tries: 0 });
    }
    this.dropOldest();
  }

  async send(): Promise<void> {
    const batch = [...this.waitingByPayment.values()];
    if (batch.length === 0) return;
    const views = await this.readViews(batch);
    const headers = await this.buildHeaders();
    const errors = await mapConcurrently(batch, AT_ONCE, (waiting) =>
      this.tryOne(waiting, views.get(keyOf(waiting.event)), headers),
    );
    const failures = errors.filter((error) => error !== null);
    if (failures.length > 0) {
      this.options.logger.warn('live_updates_failed', {
        failed: failures.length,
        sent: batch.length - failures.length,
        error: failures[0],
      });
    }
  }

  cutOff(): void {
    this.stopping.abort();
  }

  private dropOldest(): void {
    const dropped = Math.max(0, this.waitingByPayment.size - MAX_WAITING);
    if (dropped === 0) return;
    for (const key of [...this.waitingByPayment.keys()].slice(0, dropped)) {
      this.waitingByPayment.delete(key);
    }
    this.options.logger.warn('live_updates_dropped', { dropped });
  }

  private async readViews(
    batch: readonly Waiting[],
  ): Promise<ReadonlyMap<string, LivePaymentView>> {
    const { manager } = this.options.dataSource;
    const digests = batch.map(({ event }) => event.digest);
    const payments = await manager.findBy(PaymentEntity, { digest: In(digests) });
    const viewed = await viewPayments(manager, payments);
    return new Map(
      viewed.map(({ payment, view }) => [
        keyOf(payment),
        {
          ...view,
          cancel_url: payment.cancelUrl,
          return_on: payment.returnOn,
          auto_redirect_seconds: payment.autoRedirectSeconds,
        },
      ]),
    );
  }

  private async buildHeaders(): Promise<Headers> {
    const token = await this.options.getToken?.();
    return {
      'content-type': 'application/json',
      ...(token !== undefined && { authorization: `Bearer ${token}` }),
    };
  }

  private async tryOne(
    waiting: Waiting,
    view: LivePaymentView | undefined,
    headers: Headers,
  ): Promise<unknown> {
    waiting.tries += 1;
    try {
      if (view !== undefined) await this.push(waiting.event, view, headers);
      this.forget(waiting);
      return null;
    } catch (error) {
      if (waiting.tries === MAX_TRIES) this.forget(waiting);
      return error;
    }
  }

  private async push(
    { id, type }: PaymentEvent,
    view: LivePaymentView,
    headers: Headers,
  ): Promise<void> {
    const response = await fetch(`${this.options.baseUrl}/internal/publish/${view.id}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ id, type, state_version: view.sequence, payment: view }),
      signal: AbortSignal.any([this.stopping.signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
    });
    await response.body?.cancel();
    if (!response.ok) throw new Error(`The update was refused with ${String(response.status)}`);
  }

  private forget(waiting: Waiting): void {
    const key = keyOf(waiting.event);
    if (this.waitingByPayment.get(key) === waiting) this.waitingByPayment.delete(key);
  }
}

function isAboutPayment(event: HandedOutEvent): event is PaymentEvent {
  return event.digest !== null;
}

function keyOf({ digest }: Pick<PaymentEvent, 'digest'>): string {
  return digest.toString('hex');
}
