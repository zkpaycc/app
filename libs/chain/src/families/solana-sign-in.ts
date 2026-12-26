import { createPublicKey, verify } from 'node:crypto';
import { canonicalAccountAddress } from '@app/domain';
import { parseSolanaAddress } from '@zkpay/sdk/solana';
import type { FamilyAuthDriver, SolanaSignInInput } from './contract.js';
import { addressRequired, nonceOf, signInFailed, signInNetwork } from './sign-in.js';

const FAMILY = 'solana';
/** What goes before the bytes of an Ed25519 key in the format of RFC 8410. */
const KEY_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export const solanaAuth: FamilyAuthDriver = {
  issueSignInChallenge({ address = '', domain, origin, nodeEnv, nonce, issuedAtIso, nowMs }) {
    if (address.trim() === '') throw addressRequired(FAMILY);
    const canonicalAddress = canonicalAccountAddress(FAMILY, address);
    const input: SolanaSignInInput = {
      domain,
      address: canonicalAddress,
      statement: 'Sign in to zkpay.',
      uri: origin,
      version: '1',
      chainId: nodeEnv === 'production' ? 'mainnet' : 'devnet',
      nonce,
      issuedAt: issuedAtIso,
    };
    return {
      stored: { family: FAMILY, origin, issuedAtMs: nowMs, address: canonicalAddress, input },
      responseExtra: { input },
    };
  },

  extractSignInNonce: nonceOf,

  verifySignIn(context) {
    const { signed_message: signedMessage, signature } = context.body;
    const { input } = context.stored;
    if (typeof signedMessage !== 'string' || typeof signature !== 'string') throw signInFailed();
    if (input === undefined) throw signInFailed();
    const text = buildSolanaSignInText(input);
    if (Buffer.from(signedMessage, 'base64').toString() !== text) throw signInFailed();
    if (!isSigned(text, signature, input.address)) throw signInFailed();
    const chain = signInNetwork(FAMILY, context);
    const { address } = input;
    const account = `${chain}:${address}`;
    return Promise.resolve({ account, family: FAMILY, address, chain, wallet: 'eoa' });
  },

  verifyTextSignature: ({ address, text, signature }) =>
    Promise.resolve(isSigned(text, signature, address)),
};

export function buildSolanaSignInText(input: SolanaSignInInput): string {
  return [
    `${input.domain} wants you to sign in with your Solana account:`,
    input.address,
    '',
    input.statement,
    '',
    `URI: ${input.uri}`,
    `Version: ${input.version}`,
    `Chain ID: ${input.chainId}`,
    `Nonce: ${input.nonce}`,
    `Issued At: ${input.issuedAt}`,
  ].join('\n');
}

function isSigned(text: string, signature: string, address: string): boolean {
  try {
    const key = Buffer.concat([KEY_PREFIX, parseSolanaAddress(address)]);
    const publicKey = createPublicKey({ key, format: 'der', type: 'spki' });
    return verify(null, Buffer.from(text), publicKey, Buffer.from(signature, 'base64'));
  } catch {
    return false;
  }
}
