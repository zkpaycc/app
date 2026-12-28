import { canonicalAccountAddress } from '@app/domain';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import type { FamilyAuthDriver, SignInChallengeContext } from './contract.js';
import { addressRequired, nonceOf, signInFailed, signInNetwork } from './sign-in.js';

const FAMILY = 'sui';

export const suiAuth: FamilyAuthDriver = {
  issueSignInChallenge(context) {
    if (context.address === undefined || context.address.trim() === '') {
      throw addressRequired(FAMILY);
    }
    const address = canonicalAccountAddress(FAMILY, context.address);
    const text = buildSignInText(address, context);
    return {
      stored: {
        family: FAMILY,
        origin: context.origin,
        issuedAtMs: context.nowMs,
        address,
        challenge: { text },
      },
      responseExtra: { text },
    };
  },

  extractSignInNonce: nonceOf,

  async verifySignIn(context) {
    const { signature } = context.body;
    const { address, challenge } = context.stored;
    const text = challenge?.['text'];
    if (typeof signature !== 'string' || address === undefined || typeof text !== 'string') {
      throw signInFailed();
    }
    if (!(await isSigned(text, signature, address))) throw signInFailed();
    const chain = signInNetwork(FAMILY, context);
    return { account: `${chain}:${address}`, family: FAMILY, address, chain, wallet: 'eoa' };
  },

  verifyTextSignature: ({ address, text, signature }) => isSigned(text, signature, address),
};

function buildSignInText(
  address: string,
  { domain, origin, nodeEnv, nonce, issuedAtIso }: SignInChallengeContext,
): string {
  return [
    `${domain} wants you to sign in with your Sui account:`,
    address,
    '',
    'Sign in to zkpay.',
    '',
    `URI: ${origin}`,
    'Version: 1',
    `Chain ID: ${nodeEnv === 'production' ? 'mainnet' : 'testnet'}`,
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAtIso}`,
  ].join('\n');
}

async function isSigned(text: string, signature: string, address: string): Promise<boolean> {
  try {
    await verifyPersonalMessageSignature(new TextEncoder().encode(text), signature, {
      offline: true,
      address: canonicalAccountAddress(FAMILY, address),
    });
    return true;
  } catch {
    return false;
  }
}
