import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { resolvePrimaryFamilyNetwork, type VerifySignInContext } from './contract.js';

/** The same text for every reason, so that it does not tell which check failed. */
export function signInFailed(): ApiDomainError {
  return new ApiDomainError(
    401,
    API_ERROR_CODES.siweInvalid,
    'Sign-in failed. Request a new sign-in message.',
  );
}

export function addressRequired(family: string): ApiDomainError {
  return new ApiDomainError(
    400,
    API_ERROR_CODES.invalidRequest,
    `Query parameter "address" is required for ${family} sign-in.`,
    { param: 'address' },
  );
}

export function nonceOf({ nonce }: Readonly<Record<string, unknown>>): string {
  if (typeof nonce !== 'string' || nonce === '') throw signInFailed();
  return nonce;
}

/** The network that a session belongs to when the signed message does not name one. */
export function signInNetwork(
  family: string,
  { registry, nodeEnv, enabledNetworks }: VerifySignInContext,
): string {
  const isTestnet = nodeEnv !== 'production';
  const network = resolvePrimaryFamilyNetwork(registry, family, isTestnet, enabledNetworks);
  if (network === undefined) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweChainUnsupported,
      `The registry has no ${family} network for sign-in.`,
    );
  }
  return network;
}
