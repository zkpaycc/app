import { MerchantEntity } from '@app/db';
import type { DataSource } from 'typeorm';

export type OwnerEmailTemplate =
  | 'endpoint_failing'
  | 'endpoint_disabled'
  | 'endpoint_created'
  | 'endpoint_changed'
  | 'endpoint_deleted'
  | 'destination_changed';

export interface OwnerEmailMessage {
  readonly to: string;
  readonly merchantId: string;
  readonly template: OwnerEmailTemplate;
  readonly vars: Readonly<Record<string, string>>;
  readonly sentAt: Date;
}

export interface EmailTransport {
  send(message: OwnerEmailMessage): Promise<void>;
}

/** In-memory transport for tests (`WH-02`). */
export class MemoryEmailTransport implements EmailTransport {
  readonly sent: OwnerEmailMessage[] = [];

  send(message: OwnerEmailMessage): Promise<void> {
    this.sent.push(message);
    return Promise.resolve();
  }
}

/** Structured no-op log transport used until a production email provider is provisioned (`webhooks.md`). */
export class LogEmailTransport implements EmailTransport {
  send(message: OwnerEmailMessage): Promise<void> {
    process.stdout.write(
      `${JSON.stringify({
        event: 'owner_email_queued',
        merchant_id: message.merchantId,
        template: message.template,
      })}\n`,
    );
    return Promise.resolve();
  }
}

export interface SendOwnerEmailResult {
  readonly sent: boolean;
  readonly reason?: 'no_alert_email' | 'merchant_not_found' | 'transport_error';
}

/**
 * Best-effort owner email sender (`WH-02`, `WH-05`, `AUTH-06`, `D-173`).
 * Reads `merchants.alert_email`, skips silently when null, and NEVER throws into callers.
 */
export async function sendOwnerEmail(
  dataSource: DataSource,
  transport: EmailTransport,
  merchantId: string,
  template: OwnerEmailTemplate,
  vars: Readonly<Record<string, string>>,
): Promise<SendOwnerEmailResult> {
  try {
    const merchant = await dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: merchantId });
    if (merchant === null) {
      return { sent: false, reason: 'merchant_not_found' };
    }
    if (merchant.alertEmail === null || merchant.alertEmail.trim().length === 0) {
      return { sent: false, reason: 'no_alert_email' };
    }
    await transport.send({
      to: merchant.alertEmail.trim(),
      merchantId,
      template,
      vars,
      sentAt: new Date(),
    });
    return { sent: true };
  } catch {
    return { sent: false, reason: 'transport_error' };
  }
}
