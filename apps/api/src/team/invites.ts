import { randomBytes } from 'node:crypto';
import type { MerchantEntity } from '@app/db';
import { formatAccountDisplay } from '@app/domain';
import { generateSiweNonce } from 'viem/siwe';
import type { SessionAuth } from '../common/http.types.js';
import { keepOnce } from '../common/one-time.js';
import { failClosed, notFound } from '../common/refusals.js';
import { buildSigningText } from '../auth/actions/signing-text.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { InvitedWallet } from './plan.js';

const INVITE_TTL_SECONDS = 86_400;

export interface WalletInvite extends InvitedWallet {
  readonly id: string;
  readonly merchant: { readonly id: string; readonly displayName: string | null };
  readonly addedActionId: string;
  readonly text: string;
  readonly origin: string;
  readonly expiresAt: string;
}

export function createInvite(
  invited: InvitedWallet,
  { id, displayName }: Pick<MerchantEntity, 'id' | 'displayName'>,
  owner: SessionAuth,
  addedActionId: string,
): WalletInvite {
  const issuedAt = new Date();
  const merchant = { id, displayName };
  return {
    ...invited,
    id: randomBytes(16).toString('base64url'),
    merchant,
    addedActionId,
    origin: owner.origin,
    expiresAt: new Date(issuedAt.getTime() + INVITE_TTL_SECONDS * 1_000).toISOString(),
    text: buildSigningText({
      title: 'join merchant',
      merchant,
      origin: owner.origin,
      lines: [
        `Wallet: ${formatAccountDisplay(invited.family, invited.address)} (${invited.family})`,
        `Role: ${invited.role}`,
        `Invited by: ${formatAccountDisplay(owner.family, owner.address)}`,
      ],
      nonce: generateSiweNonce(),
      issuedAt,
    }),
  };
}

export async function keepInvite(
  invite: WalletInvite,
  { redis }: ApiRuntimeService,
): Promise<void> {
  await keepOnce(redis, inviteKey(invite.id), invite, INVITE_TTL_SECONDS);
}

/** Another wallet's invite looks the same as one that does not exist. */
export async function readInvite(
  id: string,
  { family, address }: Pick<SessionAuth, 'family' | 'address'>,
  { redis }: ApiRuntimeService,
): Promise<WalletInvite> {
  const text = await failClosed(() => redis.get(inviteKey(id)));
  const invite = text === null ? null : (JSON.parse(text) as WalletInvite);
  if (invite?.family !== family || invite.address !== address) throw notFound('Invite');
  return invite;
}

export const inviteKey = (id: string): string => `wallet_invite:${id}`;
