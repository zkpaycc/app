import { createPublicKey, verify as cryptoVerify } from 'node:crypto';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
} from '@app/domain';
import type { SolanaAccountInfo, SolanaReader } from '@zkpay/core';
import {
  createSolanaRpcReader,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';
import type { ProviderEntry, RpcProviderPool } from '../provider-pool.js';
import {
  resolvePrimaryFamilyNetwork,
  type ChainFamilyDriver,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type VerifiedSignInResult,
} from './contract.js';

// RFC 8410 SubjectPublicKeyInfo DER prefix for a 32-byte raw Ed25519 public key
const ED25519_SPKI_PREFIX = Uint8Array.from([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

export function verifyEd25519Signature(
  publicKey32: Uint8Array,
  message: Uint8Array,
  signature64: Uint8Array,
): boolean {
  if (publicKey32.length !== 32 || signature64.length !== 64) {
    return false;
  }
  const spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
  spki.set(ED25519_SPKI_PREFIX, 0);
  spki.set(publicKey32, ED25519_SPKI_PREFIX.length);
  const keyObj = createPublicKey({
    key: Buffer.from(spki),
    format: 'der',
    type: 'spki',
  });
  return cryptoVerify(null, message, keyObj, signature64);
}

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

/**
 * Verifies a Solana CAIP-122 / SIWS sign-in (`AUTH-05`).
 */
export function verifySolanaSignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly signedMessageBase64: string;
  readonly signatureBase64: string;
  readonly solanaCaip2: string;
}): VerifiedSignInResult {
  const input = params.stored.input;
  if (
    input === undefined ||
    input.domain.length === 0 ||
    input.address.length === 0 ||
    input.nonce.length === 0
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const expectedText = buildSolanaSignInText(input);
  const signedBytes = Uint8Array.from(Buffer.from(params.signedMessageBase64, 'base64'));
  const sigBytes = Uint8Array.from(Buffer.from(params.signatureBase64, 'base64'));
  const signedText = new TextDecoder('utf-8', { fatal: false }).decode(signedBytes);
  if (signedText !== expectedText) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let pubBytes: Uint8Array;
  try {
    pubBytes = parseSolanaAddress(input.address);
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  if (!verifyEd25519Signature(pubBytes, signedBytes, sigBytes)) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const storedAddr = canonicalAccountAddress('solana', input.address);
  return {
    account: `${params.solanaCaip2}:${storedAddr}`,
    family: 'solana',
    address: storedAddr,
    chain: params.solanaCaip2,
    wallet: 'eoa',
  };
}

function readerFor(provider: ProviderEntry): SolanaReader {
  return createSolanaRpcReader(provider.url, {
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        headers: { 'content-type': 'application/json', ...provider.headers },
      }),
  });
}

/**
 * Builds a `@zkpay/core` `SolanaReader` backed by a read-only `RpcProviderPool`.
 */
export function createPoolSolanaReader(pool: RpcProviderPool): SolanaReader {
  return {
    async getGenesisHash(): Promise<string> {
      const { value } = await pool.read(
        'getGenesisHash',
        { methodClass: 'head' },
        async (provider) => {
          const reader = readerFor(provider);
          return reader.getGenesisHash();
        },
      );
      return value;
    },
    async getAccountInfo(address: string): Promise<SolanaAccountInfo | null> {
      const { value } = await pool.read(
        'getAccountInfo',
        { methodClass: 'block' },
        async (provider) => {
          const reader = readerFor(provider);
          return reader.getAccountInfo(address);
        },
      );
      return value;
    },
    async getBalance(address: string): Promise<bigint> {
      const { value } = await pool.read(
        'getBalance',
        { methodClass: 'block' },
        async (provider) => {
          const reader = readerFor(provider);
          return reader.getBalance(address);
        },
      );
      return value;
    },
    async getTokenAccountBalance(ata: string): Promise<bigint | null> {
      const { value } = await pool.read(
        'getTokenAccountBalance',
        { methodClass: 'block' },
        async (provider) => {
          const reader = readerFor(provider);
          return reader.getTokenAccountBalance(ata);
        },
      );
      return value;
    },
    async getSignaturesForAddress(
      address: string,
      opts?: { readonly limit?: number },
    ): Promise<readonly string[]> {
      const { value } = await pool.read(
        'getSignaturesForAddress',
        { methodClass: 'block' },
        async (provider) => {
          const reader = readerFor(provider);
          return reader.getSignaturesForAddress(address, opts);
        },
      );
      return value;
    },
  };
}

export const solanaChainFamily: ChainFamilyDriver = {
  family: 'solana',
  transactionRequestChannel: 'solana',

  createReader(pool: RpcProviderPool): SolanaReader {
    return createPoolSolanaReader(pool);
  },

  auth: {
    issueSignInChallenge(ctx) {
      if (ctx.address === undefined || ctx.address.trim().length === 0) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Query parameter "address" is required for solana sign-in.',
          { param: 'address' },
        );
      }
      const canonicalAddr = canonicalAccountAddress('solana', ctx.address);
      const input: SolanaSignInInput = {
        domain: ctx.domain,
        address: canonicalAddr,
        statement: 'Sign in to zkpay.',
        uri: ctx.origin,
        version: '1',
        chainId: ctx.nodeEnv === 'production' ? 'mainnet' : 'devnet',
        nonce: ctx.nonce,
        issuedAt: ctx.issuedAtIso,
      };
      return {
        stored: {
          family: 'solana',
          origin: ctx.origin,
          t: ctx.nowMs,
          address: canonicalAddr,
          input,
        },
        responseExtra: { input },
      };
    },

    extractSignInNonce(body) {
      if (typeof body['nonce'] !== 'string' || body['nonce'].length === 0) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      return body['nonce'];
    },

    verifySignIn(ctx) {
      if (
        typeof ctx.body['signed_message'] !== 'string' ||
        typeof ctx.body['signature'] !== 'string'
      ) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      const isTestnet = ctx.nodeEnv !== 'production';
      const solanaCaip2 = resolvePrimaryFamilyNetwork(
        ctx.registry,
        'solana',
        isTestnet,
        ctx.enabledNetworks,
      );
      if (solanaCaip2 === undefined) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweChainUnsupported,
          'No Solana network configured in registry for sign-in.',
        );
      }
      return Promise.resolve(
        verifySolanaSignIn({
          stored: ctx.stored,
          signedMessageBase64: ctx.body['signed_message'],
          signatureBase64: ctx.body['signature'],
          solanaCaip2,
        }),
      );
    },

    verifyTextSignature(ctx) {
      try {
        const pubBytes = parseSolanaAddress(ctx.address);
        const sigBytes = Uint8Array.from(Buffer.from(ctx.signature, 'base64'));
        return Promise.resolve(
          verifyEd25519Signature(pubBytes, new TextEncoder().encode(ctx.text), sigBytes),
        );
      } catch {
        return Promise.resolve(false);
      }
    },
  },

  async buildTransactionRequest(ctx) {
    const { value: bhRes } = await ctx.pool.jsonRpc<{ value?: { blockhash?: string } }>(
      'getLatestBlockhash',
      [{ commitment: 'confirmed' }],
      { methodClass: 'head' },
    );
    const blockhash = bhRes.value?.blockhash;
    if (blockhash === undefined) {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Unable to obtain recent Solana blockhash.',
        { retryAfterSeconds: 5 },
      );
    }

    return {
      transaction: Buffer.from(
        JSON.stringify({
          payer: ctx.payerAccount,
          deposit: ctx.depositAddress,
          asset: ctx.asset,
          amount: ctx.amount,
          reference: formatSolanaAddress(ctx.digestBytes),
          recentBlockhash: blockhash,
        }),
        'utf8',
      ).toString('base64'),
      message: `Pay to zkpay deposit ${ctx.depositAddress}`,
    };
  },
};
