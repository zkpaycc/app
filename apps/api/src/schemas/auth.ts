import { z } from 'zod';
import { OWNER_ACTIONS, type OwnerActionName } from '../auth/actions/index.js';
import { oneLine } from './text.js';

const family = oneLine(32).optional().meta({
  description: 'The kind of wallet: `eip155`, `solana` or `sui`. It is `eip155` when you leave it out',
  example: 'eip155',
});

export const nonceQuery = z.strictObject({
  family,
  origin: z.string().optional().meta({
    description:
      'The https address of your site. Send it when the request has no `Origin` header, which only browsers add',
    example: 'https://app.example.com',
  }),
  address: z.string().optional().meta({
    description: 'The wallet that signs in. Solana and Sui need it',
  }),
});

export const createSessionBody = z
  .strictObject({
    family,
    message: z.string().optional().meta({ description: 'eip155: the EIP-4361 text you signed' }),
    nonce: z.string().optional().meta({ description: 'solana and sui: the nonce you asked for' }),
    signed_message: z.string().optional().meta({
      description: 'solana: the bytes that the wallet signed, in base64',
    }),
    signature: z.string(),
  })
  .meta({ id: 'CreateSessionRequestDto' });

const actionNames = Object.keys(OWNER_ACTIONS) as [OwnerActionName, ...OwnerActionName[]];

export const createActionChallengeBody = z
  .strictObject({
    action: z.enum(actionNames).meta({
      description: 'The change you want to make',
      example: 'destination.set',
    }),
    params: z.record(z.string(), z.unknown()).meta({
      description:
        'The fields you will send to the route that makes the change, without the signature. An id that is in the path goes here too, as `destination_id`, `endpoint_id` or `wallet_id`',
    }),
  })
  .meta({ id: 'CreateActionChallengeRequestDto' });
