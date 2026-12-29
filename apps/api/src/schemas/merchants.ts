import { z } from 'zod';
import { signedBy } from './actions.js';
import { destinationSet } from './destinations.js';
import { isLinkToWebsite } from './return-link.js';
import { oneLine } from './text.js';

const MAX_FIRST_WALLETS = 10;
const MAX_URL_LENGTH = 2_048;

const displayName = oneLine(120).meta({
  description: 'The name of your business. Wallets show it when they sign a change',
  example: 'Acme Ltd',
});

const defaultUrl = z
  .string()
  .trim()
  .max(MAX_URL_LENGTH)
  .refine(
    (value) => isLinkToWebsite(value),
    'must be an https link to a website, without a login, an IP address or localhost',
  )
  .nullable();

export const createMerchantBody = z
  .strictObject({ display_name: displayName })
  .meta({ id: 'CreateMerchantRequestDto' });

export const renameMerchantBody = z
  .strictObject({ display_name: displayName })
  .meta({ id: 'RenameMerchantRequestDto' });

export const settingsBody = z
  .strictObject({
    tolerance_bps: z
      .int()
      .min(0)
      .max(1_000)
      .optional()
      .meta({
        description:
          'How far below the asked amount still counts as paid, in hundredths of a percent. 100 is 1%. It applies to payments created from now on',
        example: 100,
      }),
    fast_return_mode: z
      .enum(['off', 'stablecoins_up_to', 'always'])
      .optional()
      .meta({
        description:
          'Whether the checkout page lets a payer return to your website once a full transfer is detected on chain, before confirmation',
        example: 'stablecoins_up_to',
      }),
    fast_return_max_usd_cents: z
      .int()
      .min(0)
      .max(10_000_000)
      .optional()
      .meta({
        description:
          'Maximum USDC or USDT amount in cents eligible for Fast Return when `fast_return_mode` is `stablecoins_up_to`. 5000 is $50.00',
        example: 5_000,
      }),
    auto_redirect_seconds: z
      .int()
      .min(0)
      .max(60)
      .optional()
      .meta({
        description:
          'Seconds before checkout navigates back to `redirect_url` after payment is complete or eligible for Fast Return. 0 disables automatic redirect',
        example: 5,
      }),
    default_redirect_url: defaultUrl.optional().meta({
      description: 'Default https return link applied to new payments when `redirect_url` is omitted',
      example: 'https://shop.example/thanks',
    }),
    default_cancel_url: defaultUrl.optional().meta({
      description: 'Default https back link applied to new payments when `cancel_url` is omitted',
      example: 'https://shop.example/cart',
    }),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    error: 'at least one setting must be provided',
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
