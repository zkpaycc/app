import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
} from '@app/domain';
import type { Eip155Reader } from '@zkpay/core';
import {
  createPublicClient,
  http,
  recoverMessageAddress,
  type Address,
  type Hex,
  type PublicClient,
} from 'viem';
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe';
import type { ProviderEntry, RpcProviderPool } from '../provider-pool.js';
import type {
  ChainFamilyDriver,
  StoredSignInNonce,
  VerifiedSignInResult,
} from './contract.js';

const EIP7702_DESIGNATOR_PREFIX = Uint8Array.from([0xef, 0x01, 0x00]);

function hexToUint8Array(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  return Uint8Array.from(Buffer.from(clean, 'hex'));
}

function uint8ArrayToHex(bytes: Uint8Array): string {
  return `0x${Buffer.from(bytes).toString('hex')}`;
}

/**
 * Builds a `@zkpay/core` `Eip155Reader` backed by a read-only `RpcProviderPool`.
 */
export function createPoolEip155Reader(pool: RpcProviderPool): Eip155Reader {
  return {
    async getCode(address: string): Promise<Uint8Array> {
      const { value } = await pool.jsonRpc<string>(
        'eth_getCode',
        [address, 'latest'],
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return hexToUint8Array(value);
    },
    async getBalance(address: string): Promise<bigint> {
      const { value } = await pool.jsonRpc<string>(
        'eth_getBalance',
        [address, 'latest'],
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return BigInt(value);
    },
    async call(params): Promise<Uint8Array> {
      const callObj: Record<string, string> = {
        to: params.to,
        data: uint8ArrayToHex(params.data),
      };
      let overrides: Record<string, Record<string, string>> | undefined;
      if (params.stateOverride !== undefined) {
        overrides = {};
        for (const [addr, entry] of Object.entries(params.stateOverride)) {
          const mapped: Record<string, string> = {};
          if (entry.balance !== undefined) mapped['balance'] = `0x${entry.balance.toString(16)}`;
          if (entry.code !== undefined) mapped['code'] = uint8ArrayToHex(entry.code);
          overrides[addr] = mapped;
        }
      }
      const rpcParams: unknown[] =
        overrides !== undefined ? [callObj, 'latest', overrides] : [callObj, 'latest'];
      const { value } = await pool.jsonRpc<string>(
        'eth_call',
        rpcParams,
        { methodClass: 'block' },
        (v) => typeof v === 'string' && v.startsWith('0x'),
      );
      return hexToUint8Array(value);
    },
  };
}

function publicClientFor({ url, headers }: ProviderEntry): PublicClient {
  return createPublicClient({ transport: http(url, { fetchOptions: { headers: headers ?? {} } }) });
}

/**
 * Verifies an EIP-4361 SIWE sign-in strictly per `AUTH-01` & `AUTH-04`:
 * - Rejects empty expected values before calling viem.
 * - Verifies domain, uri origin, scheme, chainId, version, issuedAt, notBefore, expirationTime.
 * - Distinguishes EOA (including 7702 EOA key) vs ERC-1271/ERC-6492 contract wallet via `recoverMessageAddress`.
 */
export async function verifyEip155SignIn(params: {
  readonly stored: StoredSignInNonce;
  readonly nonce: string;
  readonly message: string;
  readonly signature: string;
  readonly allowedChainIds: ReadonlySet<number>;
  readonly providerByChainId: ReadonlyMap<number, ProviderEntry>;
  readonly now?: Date;
}): Promise<VerifiedSignInResult> {
  if (
    params.stored.origin.length === 0 ||
    params.nonce.length === 0 ||
    params.message.length === 0 ||
    params.message.length > 2_048
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let parsed: ReturnType<typeof parseSiweMessage>;
  try {
    parsed = parseSiweMessage(params.message);
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const originUrl = new URL(params.stored.origin);
  const expectedDomain = originUrl.host;
  const expectedScheme = originUrl.protocol.replace(/:$/, '');
  const now = params.now ?? new Date();

  if (
    expectedDomain.length === 0 ||
    parsed.address === undefined ||
    parsed.chainId === undefined ||
    parsed.nonce !== params.nonce ||
    parsed.domain !== expectedDomain ||
    parsed.version !== '1' ||
    parsed.uri === undefined ||
    parsed.issuedAt === undefined
  ) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  let parsedUriOrigin: string;
  try {
    parsedUriOrigin = new URL(parsed.uri).origin;
  } catch {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsedUriOrigin !== params.stored.origin) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const messageScheme = parsed.scheme ?? 'https';
  if (messageScheme !== expectedScheme) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  if (params.allowedChainIds.size > 0 && !params.allowedChainIds.has(parsed.chainId)) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweChainUnsupported,
      `Chain ${String(parsed.chainId)} is not enabled for sign-in.`,
    );
  }

  const issuedMs = parsed.issuedAt.getTime();
  if (issuedMs < params.stored.t - 60_000 || issuedMs > now.getTime() + 60_000) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsed.expirationTime !== undefined && parsed.expirationTime.getTime() <= now.getTime()) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }
  if (parsed.notBefore !== undefined && parsed.notBefore.getTime() > now.getTime() + 60_000) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const validFields = validateSiweMessage({
    message: parsed,
    address: parsed.address,
    domain: expectedDomain,
    nonce: params.nonce,
    scheme: expectedScheme,
    time: now,
  });
  if (!validFields) {
    throw new ApiDomainError(
      401,
      API_ERROR_CODES.siweInvalid,
      'Sign-in failed. Request a new sign-in message.',
    );
  }

  const sigHex = params.signature as Hex;
  const storedAddr = canonicalAccountAddress('eip155', parsed.address);

  let walletKind: 'eoa' | 'contract' | null = null;
  try {
    const recovered = await recoverMessageAddress({
      message: params.message,
      signature: sigHex,
    });
    if (recovered.toLowerCase() === storedAddr) {
      walletKind = 'eoa';
    }
  } catch {
    // Non-65-byte ERC-6492 or contract signature falls through to chain verify
  }

  if (walletKind === null) {
    const provider = params.providerByChainId.get(parsed.chainId);
    if (provider === undefined) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }
    const client = publicClientFor(provider);
    const ok = await client
      .verifySiweMessage({
        message: params.message,
        signature: sigHex,
        address: parsed.address,
        domain: expectedDomain,
        nonce: params.nonce,
        scheme: expectedScheme,
        time: now,
      })
      .catch(() => false);
    if (!ok) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }
    walletKind = 'contract';
  }

  const chain = `eip155:${String(parsed.chainId)}`;
  return {
    account: `${chain}:${storedAddr}`,
    family: 'eip155',
    address: storedAddr,
    chain,
    wallet: walletKind,
    ...(parsed.expirationTime !== undefined ? { expirationTime: parsed.expirationTime } : {}),
  };
}

export const eip155ChainFamily: ChainFamilyDriver = {
  family: 'eip155',

  createReader(pool: RpcProviderPool): Eip155Reader {
    return createPoolEip155Reader(pool);
  },

  auth: {
    issueSignInChallenge(ctx) {
      return {
        stored: { family: 'eip155', origin: ctx.origin, t: ctx.nowMs },
      };
    },

    extractSignInNonce(body) {
      if (typeof body['message'] !== 'string' || typeof body['signature'] !== 'string') {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      if (body['message'].length > 2_048) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      const match = /\bNonce:\s*([A-Za-z0-9]+)/.exec(body['message']);
      if (match?.[1] === undefined) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      return match[1];
    },

    async verifySignIn(ctx) {
      const chainIds = new Set<number>();
      const providerByChainId = new Map<number, ProviderEntry>();
      const networks =
        ctx.enabledNetworks.length > 0
          ? ctx.enabledNetworks
          : ctx.registry.listNetworks({ family: 'eip155' }).map((n) => n.caip2);

      for (const caip2 of networks) {
        if (!caip2.startsWith('eip155:')) continue;
        const cid = Number.parseInt(caip2.slice('eip155:'.length), 10);
        if (!Number.isInteger(cid) || cid <= 0) continue;
        chainIds.add(cid);
        const provider = ctx.getProvider(caip2);
        if (provider !== undefined) {
          providerByChainId.set(cid, provider);
        }
      }

      return verifyEip155SignIn({
        stored: ctx.stored,
        nonce: ctx.nonce,
        message: ctx.body['message'] as string,
        signature: ctx.body['signature'] as string,
        allowedChainIds: chainIds,
        providerByChainId,
        ...(ctx.now !== undefined ? { now: ctx.now } : {}),
      });
    },

    async verifyTextSignature(ctx) {
      const storedAddr = canonicalAccountAddress('eip155', ctx.address);
      const sigHex = ctx.signature as Hex;
      try {
        const recovered = await recoverMessageAddress({
          message: ctx.text,
          signature: sigHex,
        });
        if (recovered.toLowerCase() === storedAddr) return true;
      } catch {
        // Fall through to ERC-1271/6492 RPC verification
      }
      if (ctx.provider !== undefined) {
        return publicClientFor(ctx.provider)
          .verifyMessage({
            address: storedAddr as Address,
            message: ctx.text,
            signature: sigHex,
          })
          .catch(() => false);
      }
      return false;
    },

    async canContractWalletMatchEoa(ctx) {
      const reader = ctx.reader as Eip155Reader | undefined;
      if (reader === undefined) return false;
      try {
        const code = await reader.getCode(ctx.address);
        return (
          code.length >= 3 &&
          code[0] === EIP7702_DESIGNATOR_PREFIX[0] &&
          code[1] === EIP7702_DESIGNATOR_PREFIX[1] &&
          code[2] === EIP7702_DESIGNATOR_PREFIX[2]
        );
      } catch {
        return false;
      }
    },
  },
};
