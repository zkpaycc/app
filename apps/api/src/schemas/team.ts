import { z } from 'zod';
import { signedBy } from './actions.js';
import { family } from './destinations.js';
import { oneLine, uuid } from './text.js';

export const walletLink = z.strictObject({
  family,
  address: oneLine(200).meta({ description: 'The wallet that may join your team' }),
  role: oneLine(32).default('staff').meta({ description: 'Only `staff` can be invited' }),
});

export const walletRemove = z.strictObject({ wallet_id: uuid });

export const inviteWalletBody = signedBy(walletLink).meta({ id: 'InviteWalletRequestDto' });

export const acceptInviteBody = z
  .strictObject({
    signature: z.string().min(1).meta({
      description: "The invited wallet's signature of the invite's `text`",
    }),
  })
  .meta({ id: 'AcceptWalletInviteRequestDto' });
