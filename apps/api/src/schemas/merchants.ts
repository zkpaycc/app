import { z } from 'zod';
import { ACCOUNT, CHECKOUT, DESTINATION, DESTINATION_WALLET, PAYMENT } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { networkInput } from './destinations.js';
import { isLinkToWebsite } from './return-link.js';
import { oneLine } from './text.js';

const MAX_FIRST_WALLETS = 20;
const MAX_ADDRESS_LENGTH = 200;
const MAX_URL_LENGTH = 2_048;

const displayName = oneLine(120).meta({
  description: 'The name of your business, at most 120 characters. Wallets show it when they sign a change.',
  example: ACCOUNT.display_name,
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
          'How much less than the asked amount still counts as paid, in basis points, from 0 to 1000: 100 is 1%.',
        example: PAYMENT.tolerance_bps,
      }),
    fast_return_mode: z
      .enum(['off', 'stablecoins_up_to', 'always'])
      .optional()
      .meta({
        description:
          'Which new one-time payments let the payer return to your website before the transfer is confirmed. `off`: none. `stablecoins_up_to`: those in USDC or USDT up to `fast_return_max_usd_cents`. `always`: all of them. `return_on` on a payment takes precedence.',
        example: 'stablecoins_up_to',
      }),
    fast_return_max_usd_cents: z
      .int()
      .min(0)
      .max(10_000_000)
      .optional()
      .meta({
        description:
          'The largest USDC or USDT amount that `stablecoins_up_to` covers, in US cents: 5000 is $50.00.',
        example: 5_000,
      }),
    auto_redirect_seconds: z
      .int()
      .min(0)
      .max(60)
      .optional()
      .meta({
        description:
          'How many seconds the checkout page waits before it sends the payer to `redirect_url`, from 0 to 60. 0 turns the automatic redirect off.',
        example: CHECKOUT.auto_redirect_seconds,
      }),
    default_redirect_url: defaultUrl.optional().meta({
      description: 'The `redirect_url` of new payments that come without one: an https link to your website, or `null` for none.',
      example: PAYMENT.redirect_url,
    }),
    default_cancel_url: defaultUrl.optional().meta({
      description: 'The `cancel_url` of new payments that come without one: an https link to your website, or `null` for none.',
      example: CHECKOUT.cancel_url,
    }),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    error: 'at least one setting must be provided',
  })
  .meta({ id: 'MerchantSettingsRequestDto' });

const onboardingDestination = z.strictObject({
  network: networkInput,
  destination: oneLine(MAX_ADDRESS_LENGTH).meta({
    description: 'The address of your wallet for this network.',
    example: DESTINATION_WALLET,
  }),
});

export const onboardingSetup = z.strictObject({
  destinations: z
    .array(onboardingDestination)
    .min(1)
    .max(MAX_FIRST_WALLETS)
    .meta({
      description: 'Your wallets, at most one for each network.',
      example: [{ network: DESTINATION.network, destination: DESTINATION_WALLET }],
    }),
  create_starter_keys: z.boolean().default(false).meta({
    description: 'Send `true` to also create one test key and one live key, both with every scope.',
    example: true,
  }),
});

export const onboardingBody = signedBy(onboardingSetup).meta({ id: 'OnboardingRequestDto' });
