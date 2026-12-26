import { formatAccountDisplay } from '@app/domain';
import { walletLink, walletRemove } from '../../schemas/team.js';
import { findRemovable, planWalletLink } from '../../team/plan.js';
import { ownerAction } from './action.js';

export const linkWallet = ownerAction(walletLink, async (request, _scope, runtime) => {
  const invited = await planWalletLink(request, runtime);
  return {
    title: 'invite a wallet',
    lines: [`Wallet: ${describeWallet(invited)}`, `Role: ${invited.role}`],
    params: { ...invited },
  };
});

export const removeWallet = ownerAction(
  walletRemove,
  async ({ wallet_id: id }, scope, runtime) => {
    const wallet = await findRemovable(scope, id, runtime);
    return {
      title: 'remove a wallet',
      lines: [`Wallet: ${describeWallet(wallet)}`, `Role: ${wallet.role}`, `Wallet id: ${id}`],
      params: { wallet_id: id },
    };
  },
);

function describeWallet({ family, address }: { readonly family: string; readonly address: string }) {
  return `${formatAccountDisplay(family, address)} (${family})`;
}
