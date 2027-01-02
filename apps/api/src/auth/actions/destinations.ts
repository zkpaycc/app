import { parseCaip10 } from '@zkpay/core';
import {
  fieldsOfFirst,
  findRetirable,
  onboardingParams,
  planDestinationSet,
  planFirstDestinations,
} from '../../destinations/plan.js';
import { assertWalletAccepted } from '../../destinations/wallet.js';
import { destinationRetire, destinationSet } from '../../schemas/destinations.js';
import { onboardingSetup } from '../../schemas/merchants.js';
import { ownerAction } from './action.js';

export const setDestination = ownerAction(destinationSet, async (change, scope, runtime) => {
  const { livemode, address, items, params } = await planDestinationSet(change, scope, runtime);
  await Promise.all(items.map(({ wallet }) => assertWalletAccepted(wallet, runtime)));

  if (items.length === 1 && items[0] !== undefined) {
    const { wallet, replaced } = items[0];
    return {
      title: replaced === null ? 'add a destination' : 'change your destination',
      lines: [
        `Mode: ${livemode ? 'live' : 'test'}`,
        `Network: ${wallet.networkName} (${wallet.network})`,
        `New destination: ${wallet.address}`,
        ...(replaced === null ? [] : [`Replaces: ${addressOf(replaced)}`]),
        'Applies to: new ids only; issued ids keep paying their own destination',
      ],
      params,
    };
  }

  return {
    title: 'set destinations',
    lines: [
      `Mode: ${livemode ? 'live' : 'test'}`,
      `New destination: ${address}`,
      ...items.map(
        ({ wallet, replaced }) =>
          `Network: ${wallet.networkName} (${wallet.network}), ${
            replaced === null ? 'new' : `replaces ${addressOf(replaced)}`
          }`,
      ),
      'Applies to: new ids only; issued ids keep paying their own destination',
    ],
    params,
  };
});

export const retireDestination = ownerAction(
  destinationRetire,
  async ({ destination_id: id }, scope, runtime) => {
    const destination = await findRetirable(scope, id, runtime);
    const networkName =
      runtime.registry.client.getNetwork(destination.network)?.name ?? destination.network;
    return {
      title: 'retire a destination',
      lines: [
        `Mode: ${destination.livemode ? 'live' : 'test'}`,
        `Network: ${networkName} (${destination.network})`,
        `Destination: ${addressOf(destination)}`,
      ],
      params: { destination_id: id },
    };
  },
);

export const setUpOnboarding = ownerAction(onboardingSetup, async (setup, scope, runtime) => {
  const wallets = await planFirstDestinations(setup.destinations, scope, runtime);
  await Promise.all(
    wallets.map((wallet, index) => assertWalletAccepted(wallet, runtime, fieldsOfFirst(index))),
  );
  return {
    title: 'add your destinations',
    lines: [
      ...wallets.map(
        ({ networkName, network, address }) => `Destination (${networkName}, ${network}): ${address}`,
      ),
      ...(setup.create_starter_keys
        ? ['Starter API keys: test + live (payments:read, payments:write)']
        : []),
    ],
    params: onboardingParams(wallets, setup.create_starter_keys),
  };
});

function addressOf({ caip10 }: { readonly caip10: string }): string {
  return parseCaip10(caip10)?.address ?? caip10;
}
