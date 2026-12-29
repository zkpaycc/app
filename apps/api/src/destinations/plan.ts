import {
  findActiveOwnerDestination,
  findOwnerDestination,
  getOwnerDestination,
  type DestinationEntity,
  type OwnerScope,
} from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { z } from 'zod';
import { invalidRequest } from '../common/input.js';
import { notFound } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { destinationSet } from '../schemas/destinations.js';
import { parseWallet, type DestinationWallet, type WalletFields } from './wallet.js';

export interface DestinationPlan {
  readonly wallet: DestinationWallet;
  readonly replaced: DestinationEntity | null;
  readonly params: {
    readonly family: string;
    readonly destination: string;
    readonly replaces: string | null;
  };
}

export async function planDestinationSet(
  { family, destination }: Pick<z.output<typeof destinationSet>, 'family' | 'destination'>,
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<DestinationPlan> {
  const wallet = parseWallet(family, destination, runtime);
  await assertNotActive(wallet, scope, runtime, 'destination');
  const replaced = await findActiveOwnerDestination(runtime.dataSource.manager, scope, family);
  return {
    wallet,
    replaced,
    params: { family, destination: wallet.caip10, replaces: replaced?.caip10 ?? null },
  };
}

export async function planFirstDestinations(
  requested: readonly { readonly family: string; readonly destination: string }[],
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<readonly DestinationWallet[]> {
  const wallets = requested.map(({ family, destination }, index) =>
    parseWallet(family, destination, runtime, fieldsOfFirst(index)),
  );
  for (const [index, wallet] of wallets.entries()) {
    const field = fieldsOfFirst(index).address;
    const isRepeated = wallets.slice(0, index).some((earlier) => earlier.family === wallet.family);
    if (isRepeated) {
      throw invalidRequest(`${field} repeats a network family already in the list.`, field);
    }
    await assertFamilyOpen(wallet, scope, runtime, field);
  }
  return wallets;
}

export function fieldsOfFirst(index: number): WalletFields {
  const entry = `destinations[${String(index)}]`;
  return { family: `${entry}.family`, address: `${entry}.destination` };
}

export function onboardingParams(
  wallets: readonly DestinationWallet[],
  createStarterKeys: boolean,
): Readonly<Record<string, unknown>> {
  return {
    destinations: wallets.map(({ family, caip10 }) => ({ family, destination: caip10 })),
    create_starter_keys: createStarterKeys,
  };
}

export async function findRetirable(
  scope: OwnerScope,
  id: string,
  { dataSource }: ApiRuntimeService,
): Promise<DestinationEntity> {
  const destination = await getOwnerDestination(dataSource.manager, scope, id);
  if (destination === null) throw notFound('Destination', 'destination_id');
  if (destination.status === 'retired') throw alreadyRetired();
  return destination;
}

export function alreadyActive(param: string): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.destinationAlreadyActive,
    'New payments can already go to this wallet.',
    { param },
  );
}

export function alreadyRetired(): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.destinationAlreadyRetired,
    'This destination was already retired.',
  );
}

export function activeChanged(param: string): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.destinationAlreadyActive,
    'Your active destination for this network family changed before this request finished. Try again.',
    { param },
  );
}

async function assertNotActive(
  wallet: DestinationWallet,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
  param: string,
): Promise<void> {
  const known = await findOwnerDestination(dataSource.manager, scope, wallet);
  if (known?.status === 'active') throw alreadyActive(param);
}

async function assertFamilyOpen(
  wallet: DestinationWallet,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
  param: string,
): Promise<void> {
  const active = await findActiveOwnerDestination(dataSource.manager, scope, wallet.family);
  if (active !== null) throw alreadyActive(param);
}
