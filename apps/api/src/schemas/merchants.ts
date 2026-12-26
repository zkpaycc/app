import { z } from 'zod';
import { signedBy } from './actions.js';
import { destinationSet } from './destinations.js';
import { oneLine } from './text.js';

const MAX_FIRST_WALLETS = 10;

const displayName = oneLine(120).meta({
  description: 'The name of your business. Wallets show it when they sign a change',
  example: 'Acme Ltd',
});

export const createMerchantBody = z
  .strictObject({ display_name: displayName })
  .meta({ id: 'CreateMerchantRequestDto' });

export const renameMerchantBody = z
  .strictObject({ display_name: displayName })
  .meta({ id: 'RenameMerchantRequestDto' });

export const settingsBody = z
  .strictObject({
    tolerance_bps: z.int().min(0).max(1_000).meta({
      description:
        'How far below the asked amount still counts as paid, in hundredths of a percent. 100 is 1%. It applies to payments created from now on',
      example: 100,
    }),
  })
  .meta({ id: 'MerchantSettingsRequestDto' });

export const onboardingSetup = z.strictObject({
  destinations: z
    .array(destinationSet.pick({ family: true, destination: true }))
    .min(1)
    .max(MAX_FIRST_WALLETS),
  create_starter_keys: z.boolean().default(false).meta({
    description: 'Also create one test key and one live key, with every scope',
  }),
});

export const onboardingBody = signedBy(onboardingSetup).meta({ id: 'OnboardingRequestDto' });
