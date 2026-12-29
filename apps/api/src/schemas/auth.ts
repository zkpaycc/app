import { z } from 'zod';
import { OWNER_ACTIONS, type OwnerActionName } from '../auth/actions/index.js';
import { DESTINATION_WALLET, OWNER_WALLET, SIGN_IN, SITE } from '../openapi/examples.dto.js';
import { oneLine } from './text.js';

const family = oneLine(32).optional().meta({
  description: 'The network family of the wallet: `eip155`, `solana` or `sui`. The default is `eip155`.',
  example: 'eip155',
});

export const nonceQuery = z.strictObject({
  family,
  origin: z.string().optional().meta({
    description:
      'The https address of the site that the wallet signs in to. Send it if the request has no `Origin` header, which browsers add on their own.',
    example: SITE,
  }),
  address: z.string().optional().meta({
    description: 'The address of the wallet that signs in. Required for `solana` and `sui`.',
    example: OWNER_WALLET,
  }),
});

export const createSessionBody = z
  .strictObject({
    family,
    message: z.string().optional().meta({
      description: 'Only for `eip155`: the EIP-4361 message that the wallet signed, with the nonce in it.',
      example: SIGN_IN.eip155_message,
    }),
    nonce: z.string().optional().meta({
      description: 'Only for `solana` and `sui`: the `nonce` from `GET /v2/auth/nonce`.',
      example: SIGN_IN.nonce,
    }),
    signed_message: z.string().optional().meta({
      description: 'Only for `solana`: the bytes that the wallet signed, in base64.',
      example: SIGN_IN.solana_signed_message,
    }),
    signature: z.string().meta({
      description: 'What the wallet returned: hex for `eip155`, base64 for `solana` and `sui`.',
      example: SIGN_IN.eip155_signature,
    }),
  })
  .meta({ id: 'CreateSessionRequestDto' });

const actionNames = Object.keys(OWNER_ACTIONS) as [OwnerActionName, ...OwnerActionName[]];

export const createActionChallengeBody = z
  .strictObject({
    action: z.enum(actionNames).meta({
      description: 'The change you want to make.',
      example: 'destination.set',
    }),
    params: z.record(z.string(), z.unknown()).meta({
      description:
        'The body that you will send to the route of the change, without the nonce and the signature. If the path of that route has an id, add it as `destination_id`, `endpoint_id` or `wallet_id`.',
      example: { family: 'eip155', destination: DESTINATION_WALLET },
    }),
  })
  .meta({ id: 'CreateActionChallengeRequestDto' });
