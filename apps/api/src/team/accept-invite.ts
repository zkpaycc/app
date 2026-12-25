import { insertMerchantAction, isWalletLinked, linkWallet, type LinkedWallet } from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { canonicalizeParams } from '../auth/actions/canonical-params.js';
import { verifiedChainOf } from '../auth/wallet-member.js';
import { isSignedByWallet } from '../auth/wallet-signature.js';
import type { SessionAuth } from '../common/http.types.js';
import { takeOnce } from '../common/one-time.js';
import { notFound } from '../common/refusals.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { inviteKey, readInvite } from './invites.js';
import { alreadyLinked } from './plan.js';

/** The invite is used up only when the invited wallet has agreed and can join. */
export async function acceptInvite(
  id: string,
  invited: SessionAuth,
  signature: string,
  runtime: ApiRuntimeService,
): Promise<LinkedWallet> {
  const invite = await readInvite(id, invited, runtime);
  if (!(await isSignedByWallet(invited, invite.text, signature, runtime))) {
    throw new ApiDomainError(
      403,
      API_ERROR_CODES.actionSignatureInvalid,
      'The signature is not from the invited wallet.',
      { param: 'signature' },
    );
  }
  const { redis, dataSource } = runtime;
  if (await isWalletLinked(dataSource.manager, invite)) throw alreadyLinked();
  if ((await takeOnce(redis, inviteKey(id))) === null) throw notFound('Invite');

  return dataSource.transaction(async (manager) => {
    const { id: joinedActionId } = await insertMerchantAction(manager, {
      ...canonicalizeParams({ invite_id: id, role: invite.role }),
      merchantId: invite.merchant.id,
      account: invited.account,
      action: 'wallet.join',
      origin: invite.origin,
      signedText: invite.text,
      signature,
    });
    const linked = await linkWallet(manager, {
      merchantId: invite.merchant.id,
      family: invite.family,
      address: invite.address,
      verifiedChain: verifiedChainOf(invited),
      role: invite.role,
      linkSignature: signature,
      addedActionId: invite.addedActionId,
      joinedActionId,
    });
    if (linked === null) throw alreadyLinked();
    return linked;
  });
}
