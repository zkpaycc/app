import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
} from '@app/domain';
import { verifyPersonalMessageSignature } from '@mysten/sui/verify';
import type {
  SuiBalanceBreakdown,
  SuiCoinObject,
  SuiObjectInfo,
  SuiPackageInfo,
  SuiReader,
} from '@zkpay/core';
import { createSuiGraphqlReader, parseSuiAddress } from '@zkpay/family-sui';
import { createSuiGrpcReader } from '@zkpay/family-sui/grpc';
import { getPublicRpcs } from '@zkpay/registry/public-rpcs';
import type { ProviderEntry, RpcProviderPool } from '../provider-pool.js';
import {
  resolvePrimaryFamilyNetwork,
  type ChainFamilyDriver,
  type StoredSignInNonce,
  type VerifiedSignInResult,
} from './contract.js';

export function buildSuiSignInText(params: {
  readonly domain: string;
  readonly address: string;
  readonly uri: string;
  readonly chainId: string;
  readonly nonce: string;
  readonly issuedAt: string;
}): string {
  return [
    `${params.domain} wants you to sign in with your Sui account:`,
    params.address,
    '',
    'Sign in to zkpay.',
    '',
    `URI: ${params.uri}`,
    'Version: 1',
    `Chain ID: ${params.chainId}`,
    `Nonce: ${params.nonce}`,
    `Issued At: ${params.issuedAt}`,
  ].join('\n');
}

/**
 * Verifies a Sui personal-message CAIP-122 sign-in (`AUTH-05`).
 * Always passes mandatory `address` so signatures from any other key are refused.
 */
export async function verifySuiSignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly signatureBase64: string;
  readonly suiCaip2: string;
}): Promise<VerifiedSignInResult> {
  if (
    params.stored.text === undefined ||
    params.stored.text.length === 0 ||
    params.stored.address === undefined ||
    params.stored.address.length === 0
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const storedAddr = canonicalAccountAddress('sui', params.stored.address);
  parseSuiAddress(storedAddr);

  try {
    await verifyPersonalMessageSignature(
      new TextEncoder().encode(params.stored.text),
      params.signatureBase64,
      { offline: true, address: storedAddr },
    );
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  return {
    account: `${params.suiCaip2}:${storedAddr}`,
    family: 'sui',
    address: storedAddr,
    chain: params.suiCaip2,
    wallet: 'eoa',
  };
}

function isGraphqlUrl(url: string): boolean {
  return /\/graphql(?:[/?#]|$)/i.test(url);
}

function isGraphqlProvider({ transport, url }: ProviderEntry): boolean {
  return transport === undefined ? isGraphqlUrl(url) : transport === 'graphql';
}

/**
 * GraphQL URL that still has the publish transaction of the `sui/1` package after a full node
 * prunes it. The SDK sends no headers to it, so a provider with a key cannot serve here.
 */
function suiHistoryUrl({ network, providers }: RpcProviderPool): string | undefined {
  const configured = providers.find(
    (provider) => isGraphqlProvider(provider) && provider.headers === undefined,
  );
  return configured?.url ?? getPublicRpcs(network).find(isGraphqlUrl);
}

function buildSuiReader(pool: RpcProviderPool, provider: ProviderEntry): SuiReader {
  if (isGraphqlProvider(provider)) {
    return createSuiGraphqlReader([provider.url]);
  }
  const historyUrl = suiHistoryUrl(pool);
  return createSuiGrpcReader(provider.url, {
    network: pool.network.endsWith(':testnet') ? 'testnet' : 'mainnet',
    ...(historyUrl === undefined ? {} : { historyUrl }),
  });
}

/**
 * Builds a `@zkpay/core` `SuiReader` backed by a read-only `RpcProviderPool`, routing
 * seamlessly across gRPC (`transport: 'grpc'`) and GraphQL (`transport: 'graphql'`) endpoints
 * configured in the same `rpc-config.json`.
 */
export function createPoolSuiReader(pool: RpcProviderPool): SuiReader {
  return {
    async chainIdentifier(): Promise<string> {
      const { value } = await pool.read(
        'sui_chainIdentifier',
        { methodClass: 'head' },
        async (provider) => buildSuiReader(pool, provider).chainIdentifier(),
      );
      return value;
    },
    async getPackage(packageId: string): Promise<SuiPackageInfo | null> {
      const { value } = await pool.read(
        'sui_getPackage',
        { methodClass: 'block' },
        async (provider) => buildSuiReader(pool, provider).getPackage(packageId),
      );
      return value;
    },
    async getObject(objectId: string): Promise<SuiObjectInfo | null> {
      const { value } = await pool.read(
        'sui_getObject',
        { methodClass: 'block' },
        async (provider) => buildSuiReader(pool, provider).getObject(objectId),
      );
      return value;
    },
    async getBalance(owner: string, coinType: string): Promise<SuiBalanceBreakdown> {
      const { value } = await pool.read(
        'sui_getBalance',
        { methodClass: 'block' },
        async (provider) =>
          buildSuiReader(pool, provider).getBalance(owner, coinType),
      );
      return value;
    },
    async listCoins(owner: string, coinType: string): Promise<readonly SuiCoinObject[]> {
      const { value } = await pool.read(
        'sui_listCoins',
        { methodClass: 'block' },
        async (provider) =>
          buildSuiReader(pool, provider).listCoins(owner, coinType),
      );
      return value;
    },
  };
}

export const suiChainFamily: ChainFamilyDriver = {
  family: 'sui',

  createReader(pool: RpcProviderPool): SuiReader {
    return createPoolSuiReader(pool);
  },

  inferPublicRpcTransport(url: string) {
    return isGraphqlUrl(url) ? 'graphql' : 'grpc';
  },

  auth: {
    issueSignInChallenge(ctx) {
      if (ctx.address === undefined || ctx.address.trim().length === 0) {
        throw new ApiDomainError(
          400,
          API_ERROR_CODES.invalidRequest,
          'Query parameter "address" is required for sui sign-in.',
          { param: 'address' },
        );
      }
      const canonicalAddr = canonicalAccountAddress('sui', ctx.address);
      const text = buildSuiSignInText({
        domain: ctx.domain,
        address: canonicalAddr,
        uri: ctx.origin,
        chainId: ctx.nodeEnv === 'production' ? 'mainnet' : 'testnet',
        nonce: ctx.nonce,
        issuedAt: ctx.issuedAtIso,
      });
      return {
        stored: {
          family: 'sui',
          origin: ctx.origin,
          t: ctx.nowMs,
          address: canonicalAddr,
          text,
        },
        responseExtra: { text },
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

    async verifySignIn(ctx) {
      if (typeof ctx.body['signature'] !== 'string') {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      const isTestnet = ctx.nodeEnv !== 'production';
      const suiCaip2 = resolvePrimaryFamilyNetwork(
        ctx.registry,
        'sui',
        isTestnet,
        ctx.enabledNetworks,
      );
      if (suiCaip2 === undefined) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweChainUnsupported,
          'No Sui network configured in registry for sign-in.',
        );
      }
      return verifySuiSignIn({
        stored: ctx.stored,
        signatureBase64: ctx.body['signature'],
        suiCaip2,
      });
    },

    async verifyTextSignature(ctx) {
      try {
        const storedAddr = canonicalAccountAddress('sui', ctx.address);
        await verifyPersonalMessageSignature(
          new TextEncoder().encode(ctx.text),
          ctx.signature,
          { offline: true, address: storedAddr },
        );
        return true;
      } catch {
        return false;
      }
    },
  },
};
