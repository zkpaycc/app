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
  const { wallet, replaced, params } = await planDestinationSet(change, scope, runtime);
  await assertWalletAccepted(wallet, runtime);
  return {
    title: replaced === null ? 'add a destination' : 'change your destination',
    lines: [
      `Network family: ${wallet.family}`,
      `New destination: ${wallet.address}`,
      ...(replaced === null ? [] : [`Replaces: ${addressOf(replaced)}`]),
      'Applies to: new ids only; issued ids keep paying their own destination',
    ],
    params,
  };
});

export const retireDestination = ownerAction(
  destinationRetire,
  async ({ destination_id: id }, scope, runtime) => {
    const destination = await findRetirable(scope, id, runtime);
    return {
      title: 'retire a destination',
      lines: [`Network family: ${destination.family}`, `Destination: ${addressOf(destination)}`],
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
      ...wallets.map(({ family, address }) => `Destination (${family}): ${address}`),
      ...(setup.create_starter_keys
        ? ['Starter API keys: test + live (payments:read, payments:write)']
        : []),
    ],
    params: onboardingParams(wallets, setup.create_starter_keys),
  };
});

function addressOf({ caip10 }: { readonly caip10: string }): string {
  return caip10.slice(caip10.lastIndexOf(':') + 1);
}
