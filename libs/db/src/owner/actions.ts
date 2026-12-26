import type { EntityManager } from 'typeorm';
import { MerchantActionEntity, type DestinationChange } from '../entities/index.js';

export interface SignedAction {
  readonly merchantId: string;
  readonly account: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: Buffer;
  readonly origin: string;
  readonly signedText: string;
  readonly signature: string;
}

export async function insertMerchantAction(
  manager: EntityManager,
  signed: SignedAction,
  change: DestinationChange | null = null,
): Promise<MerchantActionEntity> {
  return manager.getRepository(MerchantActionEntity).save({ ...signed, change });
}
