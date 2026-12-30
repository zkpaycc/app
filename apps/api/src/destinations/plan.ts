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
import {
  parseWalletForNetwork,
  resolveDestinationNetwork,
  type DestinationWallet,
  type WalletFields,
} from './wallet.js';

export interface DestinationSetItem {
  readonly wallet: DestinationWallet;
  readonly replaced: DestinationEntity | null;
}

export interface DestinationSetPlan {
  readonly family: string;
  readonly livemode: boolean;
  readonly address: string;
  readonly items: readonly DestinationSetItem[];
  readonly params: {
    readonly family: string;
    readonly livemode: boolean;
    readonly destination: string;
    readonly changes: readonly { readonly network: string; readonly replaces: string | null }[];
  };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export async function planDestinationSet(
  { networks, destination }: Pick<z.output<typeof destinationSet>, 'networks' | 'destination'>,
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<DestinationSetPlan> {
  const seen = new Set<string>();
  const resolved = networks.map((input, index) => {
    const field = `networks[${String(index)}]`;
    const net = resolveDestinationNetwork(input, runtime, field);
    if (seen.has(net.caip2)) {
      throw invalidRequest(`${field} repeats ${net.name}.`, field);
    }
    seen.add(net.caip2);
    return { net, field };
  });

  const first = resolved[0];
  if (first === undefined) {
    throw invalidRequest('Choose at least one network.', 'networks');
  }
  const family = first.net.family;
  const livemode = !first.net.testnet;
  for (const { net, field } of resolved.slice(1)) {
    if (net.family !== family) {
      throw invalidRequest('Every network in one request must belong to the same family.', field);
    }
    if (!net.testnet !== livemode) {
      throw invalidRequest('Cannot mix mainnet and testnet networks in one request.', field);
    }
  }

  const ordered = resolved.toSorted((a, b) => compareCodeUnits(a.net.caip2, b.net.caip2));
  const items: DestinationSetItem[] = [];
  for (const { net, field } of ordered) {
    const wallet = parseWalletForNetwork(net.caip2, destination, runtime, {
      network: field,
      address: 'destination',
    });
    await assertNotActive(wallet, scope, runtime, 'destination');
    const replaced = await findActiveOwnerDestination(
      runtime.dataSource.manager,
      scope,
      wallet.network,
    );
    items.push({ wallet, replaced });
  }

  const address = items[0]?.wallet.address ?? destination;
  return {
    family,
    livemode,
    address,
    items,
    params: {
      family,
      livemode,
      destination: address,
      changes: items.map(({ wallet, replaced }) => ({
        network: wallet.network,
        replaces: replaced === null ? null : addressOfCaip10(replaced.caip10),
      })),
    },
  };
}

export async function planFirstDestinations(
  requested: readonly { readonly network: string; readonly destination: string }[],
  scope: OwnerScope,
  runtime: ApiRuntimeService,
): Promise<readonly DestinationWallet[]> {
  const wallets = requested.map(({ network, destination }, index) =>
    parseWalletForNetwork(network, destination, runtime, fieldsOfFirst(index)),
  );
  for (const [index, wallet] of wallets.entries()) {
    const field = fieldsOfFirst(index).network;
    const isRepeated = wallets.slice(0, index).some((earlier) => earlier.network === wallet.network);
    if (isRepeated) {
      throw invalidRequest(`${field} repeats a network already in the list.`, field);
    }
    await assertNetworkOpen(wallet, scope, runtime, fieldsOfFirst(index).address);
  }
  return wallets;
}

export function fieldsOfFirst(index: number): WalletFields {
  const entry = `destinations[${String(index)}]`;
  return { network: `${entry}.network`, address: `${entry}.destination` };
}

export function onboardingParams(
  wallets: readonly DestinationWallet[],
  createStarterKeys: boolean,
): Readonly<Record<string, unknown>> {
  return {
    destinations: wallets.map(({ network, caip10 }) => ({ network, destination: caip10 })),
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

export function alreadyActive(param: string, networkName?: string): ApiDomainError {
  return new ApiDomainError(
    409,
    API_ERROR_CODES.destinationAlreadyActive,
    networkName === undefined
      ? 'New payments can already go to this wallet.'
      : `New payments on ${networkName} can already go to this wallet.`,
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
    'Your active destination for this network changed before this request finished. Try again.',
    { param },
  );
}

function addressOfCaip10(caip10: string): string {
  return caip10.slice(caip10.lastIndexOf(':') + 1);
}

async function assertNotActive(
  wallet: DestinationWallet,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
  param: string,
): Promise<void> {
  const known = await findOwnerDestination(dataSource.manager, scope, wallet);
  if (known?.status === 'active') throw alreadyActive(param, wallet.networkName);
}

async function assertNetworkOpen(
  wallet: DestinationWallet,
  scope: OwnerScope,
  { dataSource }: ApiRuntimeService,
  param: string,
): Promise<void> {
  const active = await findActiveOwnerDestination(dataSource.manager, scope, wallet.network);
  if (active !== null) throw alreadyActive(param, wallet.networkName);
}
