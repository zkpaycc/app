import { z } from 'zod';
import { INVITE, STAFF_WALLET } from '../openapi/examples.dto.js';
import { signedBy } from './actions.js';
import { oneLine, uuid } from './text.js';

const family = oneLine(32).meta({
  description: 'The network family, such as `eip155` for EVM networks, `solana` or `sui`.',
  example: 'eip155',
});

export const walletLink = z.strictObject({
  family,
  address: oneLine(200).meta({
    description: 'The address of the wallet you invite.',
    example: STAFF_WALLET,
  }),
  role: oneLine(32).default('staff').meta({
    description: 'What the wallet may do. Only `staff` can be invited.',
    example: 'staff',
  }),
});

export const walletRemove = z.strictObject({ wallet_id: uuid });

export const inviteWalletBody = signedBy(walletLink).meta({ id: 'InviteWalletRequestDto' });

export const acceptInviteBody = z
  .strictObject({
    signature: z.string().min(1).meta({
      description: "The invited wallet's signature of the `text` of the invite.",
      example: INVITE.signature,
    }),
  })
  .meta({ id: 'AcceptWalletInviteRequestDto' });
