import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
  formatAccountDisplay,
} from '@app/domain';
import type { Eip155Reader } from '@zkpay/chains/evm';
import { isAddressEqual, recoverMessageAddress, type Address, type Hex } from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import type { RpcProviderPool } from '../provider-pool.js';
import type { FamilyAuthDriver, VerifySignInContext } from './contract.js';
import {
  actsThroughContract,
  isSignedByContract,
  type SignedText,
} from './eip155-contract-wallet.js';
import { signInFailed } from './sign-in.js';

const FAMILY = 'eip155';
const LONGEST_MESSAGE = 2_048;
const CLOCK_DIFFERENCE_MS = 60_000;

export const eip155Auth: FamilyAuthDriver = {
  issueSignInChallenge({ origin, nowMs }) {
    return { stored: { family: FAMILY, origin, issuedAtMs: nowMs } };
  },

  extractSignInNonce({ message, signature }) {
    if (typeof message !== 'string' || typeof signature !== 'string') throw signInFailed();
    if (message.length > LONGEST_MESSAGE) throw signInFailed();
    const nonce = /\bNonce:\s*([A-Za-z0-9]+)/.exec(message)?.[1];
    if (nonce === undefined) throw signInFailed();
    return nonce;
  },

  async verifySignIn(context) {
    const { message, signature } = context.body as { message: string; signature: Hex };
    const fields = parseSiweMessage(message);
    const { chainId, expirationTime } = fields;
    if (fields.address === undefined || chainId === undefined || !isValid(fields, context)) {
      throw signInFailed();
    }
    const chain = `${FAMILY}:${String(chainId)}`;
    const pool = context.getPool(chain);
    if (pool === undefined) throw chainNotOpen(chainId, context);
    const address = canonicalAccountAddress(FAMILY, fields.address) as Address;
    const wallet = await findSigner({ address, message, signature }, pool);
    if (wallet === undefined) throw signInFailed();
    return {
      account: `${chain}:${formatAccountDisplay(FAMILY, address)}`,
      family: FAMILY,
      address,
      chain,
      wallet,
      ...(expirationTime === undefined ? {} : { expirationTime }),
    };
  },

  async verifyTextSignature({ address, text: message, signature, pool }) {
    const signed = {
      address: canonicalAccountAddress(FAMILY, address) as Address,
      message,
      signature: signature as Hex,
    };
    return (await findSigner(signed, pool)) !== undefined;
  },

  async canContractWalletMatchEoa({ address, reader }) {
    return reader !== undefined && actsThroughContract(reader as Eip155Reader, address);
  },
};

function chainNotOpen(
  chainId: number,
  { registry, getPool }: VerifySignInContext,
): ApiDomainError {
  const open = registry
    .listNetworks({ family: FAMILY })
    .filter(({ caip2 }) => getPool(caip2) !== undefined)
    .map(({ name }) => name);
  return new ApiDomainError(
    401,
    API_ERROR_CODES.signinChainUnsupported,
    `Chain ${String(chainId)} is not open for sign-in. Open networks: ${open.join(', ') || 'none'}.`,
  );
}

function isValid(
  message: ReturnType<typeof parseSiweMessage>,
  { stored, nonce }: VerifySignInContext,
): boolean {
  const { uri = '', issuedAt } = message;
  if (!URL.canParse(uri) || new URL(uri).origin !== stored.origin) return false;
  if (issuedAt === undefined || !isRecent(issuedAt.getTime(), stored.issuedAtMs)) return false;
  const { host, protocol } = new URL(stored.origin);
  return validateSiweMessage({ message, nonce, domain: host, scheme: protocol.replace(':', '') });
}

function isRecent(issuedMs: number, nonceMs: number): boolean {
  return issuedMs >= nonceMs - CLOCK_DIFFERENCE_MS && issuedMs <= Date.now() + CLOCK_DIFFERENCE_MS;
}

async function findSigner(
  signed: SignedText,
  pool: RpcProviderPool | undefined,
): Promise<'eoa' | 'contract' | undefined> {
  if (await isSignedByKey(signed)) return 'eoa';
  if (pool !== undefined && (await isSignedByContract(pool, signed))) return 'contract';
  return undefined;
}

async function isSignedByKey({ address, ...signed }: SignedText): Promise<boolean> {
  try {
    return isAddressEqual(await recoverMessageAddress(signed), address);
  } catch {
    // Contracts take signatures of any shape.
    return false;
  }
}
