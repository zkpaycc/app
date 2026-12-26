import type { DataSource } from 'typeorm';
import { PaymentEntity, WebhookEndpointEntity } from './entities/index.js';

type StartsFromDefault =
  | 'format'
  | 'status'
  | 'amountStatus'
  | 'settlementStatus'
  | 'exceptions'
  | 'receivedConfirmed'
  | 'receivedInTime'
  | 'receivedPending'
  | 'paidAt'
  | 'resolution'
  | 'refundTxHash'
  | 'destinationRetiredAt'
  | 'stateVersion'
  | 'createdAt'
  | 'updatedAt';

export type NewPayment = Omit<PaymentEntity, StartsFromDefault>;

export async function storeNewPayment(
  dataSource: DataSource,
  payment: NewPayment,
  webhookUrl?: string,
): Promise<PaymentEntity | null> {
  const { digest } = payment;
  return dataSource.transaction(async (manager) => {
    const inserted = await manager
      .createQueryBuilder()
      .insert()
      .into(PaymentEntity)
      .values(payment)
      .orIgnore()
      .returning('digest')
      .execute();
    if ((inserted.raw as readonly unknown[]).length === 0) return null;
    if (webhookUrl !== undefined) {
      await manager.insert(WebhookEndpointEntity, { paymentDigest: digest, url: webhookUrl });
    }
    return manager.findOneByOrFail(PaymentEntity, { digest });
  });
}
