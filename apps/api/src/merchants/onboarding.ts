import {
  findActiveOwnerDestination,
  insertMerchantAction,
  lockOwnerMerchant,
  type OwnerScope,
  type SignedAction,
} from '@app/db';
import type { EntityManager } from 'typeorm';
import { createStoredApiKey } from '../auth/create-api-key.js';
import type { ApiKeyScope } from '../common/http.types.js';
import { pinWallet } from '../destinations/apply.js';
import { alreadyActive, fieldsOfFirst } from '../destinations/plan.js';
import type { DestinationWallet } from '../destinations/wallet.js';
import type {
  CreatedApiKeyDto,
  OnboardedDestinationDto,
  OnboardingDto,
} from '../openapi/account.dto.js';

export async function applyOnboarding(
  manager: EntityManager,
  scope: OwnerScope,
  setup: {
    readonly wallets: readonly DestinationWallet[];
    readonly createStarterKeys: boolean;
  },
  signed: SignedAction,
): Promise<OnboardingDto> {
  await lockOwnerMerchant(manager, scope);
  const destinations: OnboardedDestinationDto[] = [];
  for (const [index, wallet] of setup.wallets.entries()) {
    const field = fieldsOfFirst(index).address;
    const active = await findActiveOwnerDestination(manager, scope, wallet.network);
    if (active !== null) throw alreadyActive(field, wallet.networkName);
    const { id } = await pinWallet(manager, scope, wallet, signed, {
      replacedCaip10: null,
      field,
    });
    destinations.push({
      id,
      family: wallet.family,
      network: wallet.network,
      livemode: wallet.livemode,
      destination: wallet.caip10,
      status: 'active',
    });
  }
  return {
    destinations,
    api_keys: setup.createStarterKeys ? await createStarterKeys(manager, scope, signed) : [],
  };
}

async function createStarterKeys(
  manager: EntityManager,
  scope: OwnerScope,
  signed: SignedAction,
): Promise<CreatedApiKeyDto[]> {
  const { id: createdActionId } = await insertMerchantAction(manager, signed);
  const scopes: ApiKeyScope[] = ['payments:read', 'payments:write'];
  return [
    await createStoredApiKey(manager, scope, {
      name: 'Starter test key',
      scopes,
      testMode: true,
      createdActionId,
    }),
    await createStoredApiKey(manager, scope, {
      name: 'Starter live key',
      scopes,
      testMode: false,
      createdActionId,
    }),
  ];
}
