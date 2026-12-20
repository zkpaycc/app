import { createHash, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import {
  ActionSignatureEntity,
  ApiKeyEntity,
  MerchantEntity,
  MerchantWalletEntity,
} from '@app/db';
import {
  API_ERROR_CODES,
  ApiDomainError,
  canonicalAccountAddress,
  formatUtcSeconds,
} from '@app/domain';
import type { Eip155Reader } from '@zkpay/core';
import { NETWORKS } from '@zkpay/registry';
import jwt from 'jsonwebtoken';
import { generateSiweNonce } from 'viem/siwe';
import type { ApiKeyScope, RequestAuth, Role, ZkpayRequest } from '../common/http.types.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import {
  KNOWN_ACTIONS,
  asText,
  assertNoControlChars,
  buildActionSigningText,
  buildSuiSignInText,
  hashCanonicalActionParams,
  verifyEip155SignIn,
  verifyFamilyTextSignature,
  verifySolanaSignIn,
  verifySuiSignIn,
  type SolanaSignInInput,
  type StoredSignInNonce,
  type VerifiedSignInResult,
} from './verifiers.js';

const API_KEY_RE = /^zk_(live|test)_([0-9A-Za-z]{8})_([0-9A-Za-z]{32})$/;
const BASE62_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const NONCE_TTL_SECONDS = 300;
const ACTION_NONCE_TTL_SECONDS = 300;
const EIP7702_DESIGNATOR_PREFIX = Uint8Array.from([0xef, 0x01, 0x00]);

interface SessionJwtPayload {
  sub?: unknown;
  iss?: unknown;
  aud?: unknown;
  jti?: unknown;
  ver?: unknown;
  wlt?: unknown;
  exp?: unknown;
  iat?: unknown;
}

interface StoredActionChallenge {
  readonly merchantId: string;
  readonly account: string;
  readonly family: string;
  readonly address: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly paramsHashHex: string;
  readonly origin: string;
  readonly text: string;
}

export interface VerifiedActionSignaturePayload {
  readonly merchantId: string;
  readonly account: string;
  readonly action: string;
  readonly params: Record<string, unknown>;
  readonly paramsHash: Buffer;
  readonly origin: string;
  readonly signedText: string;
  readonly signature: string;
}

export function randomBase62(length: number): string {
  let out = '';
  for (let i = 0; i < length; i += 1) {
    out += BASE62_ALPHABET[randomInt(62)] ?? '0';
  }
  return out;
}

export function generateApiKeyToken(testMode: boolean): {
  readonly prefix: string;
  readonly fullKey: string;
  readonly secretHash: Buffer;
} {
  const prefix = randomBase62(8);
  const secret = randomBase62(32);
  const fullKey = `${testMode ? 'zk_test_' : 'zk_live_'}${prefix}_${secret}`;
  const secretHash = createHash('sha256').update(fullKey, 'utf8').digest();
  return { prefix, fullKey, secretHash };
}

function splitCaip10(account: string): {
  readonly family: string;
  readonly chain: string;
  readonly address: string;
} | null {
  const first = account.indexOf(':');
  if (first <= 0) return null;
  const second = account.indexOf(':', first + 1);
  if (second <= first + 1 || second >= account.length - 1) return null;
  return {
    family: account.slice(0, first),
    chain: account.slice(0, second),
    address: account.slice(second + 1),
  };
}

@Injectable()
export class AuthService {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  private parseAllowedOrigin(rawOrigin: string | undefined): string {
    if (rawOrigin === undefined || rawOrigin.trim().length === 0) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Origin header or origin query parameter is required.',
        { param: 'origin' },
      );
    }
    let parsed: URL;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Origin must be a valid URL.',
        { param: 'origin' },
      );
    }
    const isLocalhost =
      this.runtime.config.NODE_ENV !== 'production' &&
      parsed.protocol === 'http:' &&
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');

    if (parsed.protocol !== 'https:' && !isLocalhost) {
      throw new ApiDomainError(
        400,
        API_ERROR_CODES.invalidRequest,
        'Origin must use https.',
        { param: 'origin' },
      );
    }
    return parsed.origin;
  }

  private getAllowedEip155Chains(): {
    readonly chainIds: ReadonlySet<number>;
    readonly rpcUrlByChainId: ReadonlyMap<number, string>;
  } {
    const chainIds = new Set<number>();
    const rpcUrlByChainId = new Map<number, string>();
    const networks =
      this.runtime.config.enabledNetworks.length > 0
        ? this.runtime.config.enabledNetworks
        : this.runtime.registry.client
            .listNetworks({ family: 'eip155' })
            .map((n) => n.caip2);

    for (const caip2 of networks) {
      if (!caip2.startsWith('eip155:')) continue;
      const cid = Number.parseInt(caip2.slice('eip155:'.length), 10);
      if (!Number.isInteger(cid) || cid <= 0) continue;
      chainIds.add(cid);
      const pool = this.runtime.getPool(caip2);
      const firstUrl = pool?.providers[0]?.url;
      if (firstUrl !== undefined) {
        rpcUrlByChainId.set(cid, firstUrl);
      }
    }
    return { chainIds, rpcUrlByChainId };
  }

  async issueNonce(params: {
    readonly family: string;
    readonly originHeader?: string;
    readonly originQuery?: string;
    readonly address?: string;
    readonly clientIpHash: Buffer;
  }): Promise<{
    readonly nonce: string;
    readonly expires_at: string;
    readonly input?: SolanaSignInInput;
    readonly text?: string;
  }> {
    const family = params.family || 'eip155';
    if (family !== 'eip155' && family !== 'solana' && family !== 'sui') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedFamily,
        `Sign-in is not supported for family "${family}".`,
        { param: 'family' },
      );
    }

    const origin = this.parseAllowedOrigin(params.originHeader ?? params.originQuery);

    // 20/min per client IP, fail-closed (`AUTH-01`)
    await this.runtime.enforceRateLimit({
      key: `rl:nonce:${params.clientIpHash.toString('hex')}`,
      limit: 20,
      windowSeconds: 60,
      failClosed: true,
    });

    const now = new Date();
    const expiresAt = new Date(now.getTime() + NONCE_TTL_SECONDS * 1000);
    const domain = new URL(origin).host;
    const issuedAtIso = formatUtcSeconds(now);

    let storedBase: Omit<StoredSignInNonce, 't'> & { readonly t: number };
    let extraResp: { readonly input?: SolanaSignInInput; readonly text?: string } = {};

    for (let attempt = 0; attempt < 5; attempt += 1) {
      const nonce = generateSiweNonce();
      if (family === 'eip155') {
        storedBase = { family, origin, t: now.getTime() };
      } else if (family === 'solana') {
        if (params.address === undefined || params.address.trim().length === 0) {
          throw new ApiDomainError(
            400,
            API_ERROR_CODES.invalidRequest,
            'Query parameter "address" is required for solana sign-in.',
            { param: 'address' },
          );
        }
        const canonicalAddr = canonicalAccountAddress('solana', params.address);
        const input: SolanaSignInInput = {
          domain,
          address: canonicalAddr,
          statement: 'Sign in to zkpay.',
          uri: origin,
          version: '1',
          chainId: this.runtime.config.NODE_ENV === 'production' ? 'mainnet' : 'devnet',
          nonce,
          issuedAt: issuedAtIso,
        };
        storedBase = { family, origin, t: now.getTime(), address: canonicalAddr, input };
        extraResp = { input };
      } else {
        if (params.address === undefined || params.address.trim().length === 0) {
          throw new ApiDomainError(
            400,
            API_ERROR_CODES.invalidRequest,
            'Query parameter "address" is required for sui sign-in.',
            { param: 'address' },
          );
        }
        const canonicalAddr = canonicalAccountAddress('sui', params.address);
        const text = buildSuiSignInText({
          domain,
          address: canonicalAddr,
          uri: origin,
          chainId: this.runtime.config.NODE_ENV === 'production' ? 'mainnet' : 'testnet',
          nonce,
          issuedAt: issuedAtIso,
        });
        storedBase = { family, origin, t: now.getTime(), address: canonicalAddr, text };
        extraResp = { text };
      }

      try {
        const res = await this.runtime.redis.set(
          `siwe:nonce:${nonce}`,
          JSON.stringify(storedBase),
          'EX',
          NONCE_TTL_SECONDS,
          'NX',
        );
        if (res === 'OK') {
          return {
            nonce,
            expires_at: formatUtcSeconds(expiresAt),
            ...extraResp,
          };
        }
      } catch {
        throw new ApiDomainError(
          503,
          API_ERROR_CODES.serviceUnavailable,
          'Authentication nonce store unavailable.',
          { retryAfterSeconds: 5 },
        );
      }
    }

    throw new ApiDomainError(500, API_ERROR_CODES.internalError, 'Unable to allocate sign-in nonce.');
  }

  async createSession(body: Record<string, unknown>): Promise<{
    readonly token: string;
    readonly token_type: 'Bearer';
    readonly expires_at: string;
    readonly account: string;
    readonly merchant: {
      readonly id: string;
      readonly display_name: string | null;
      readonly role: Role;
    } | null;
  }> {
    const family = typeof body['family'] === 'string' ? body['family'] : 'eip155';
    if (family !== 'eip155' && family !== 'solana' && family !== 'sui') {
      throw new ApiDomainError(
        422,
        API_ERROR_CODES.unsupportedFamily,
        `Sign-in is not supported for family "${family}".`,
        { param: 'family' },
      );
    }

    let nonce: string;
    if (family === 'eip155') {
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
      // Extract nonce via quick regex/parse before atomic GETDEL
      const match = /\bNonce:\s*([A-Za-z0-9]+)/.exec(body['message']);
      if (match?.[1] === undefined) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      nonce = match[1];
    } else {
      if (typeof body['nonce'] !== 'string' || body['nonce'].length === 0) {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      nonce = body['nonce'];
    }

    // Atomic single-use burn BEFORE signature verification (`AUTH-01`, `D-59`)
    let rawStored: string | null;
    try {
      rawStored = await this.runtime.redis.getdel(`siwe:nonce:${nonce}`);
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Authentication nonce store unavailable.',
        { retryAfterSeconds: 5 },
      );
    }

    if (rawStored === null) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }

    const stored = JSON.parse(rawStored) as StoredSignInNonce;
    if (stored.family !== family) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }

    let verified: VerifiedSignInResult;
    if (family === 'eip155') {
      const { chainIds, rpcUrlByChainId } = this.getAllowedEip155Chains();
      verified = await verifyEip155SignIn({
        stored,
        nonce,
        message: body['message'] as string,
        signature: body['signature'] as string,
        allowedChainIds: chainIds,
        rpcUrlByChainId,
      });
    } else if (family === 'solana') {
      if (typeof body['signed_message'] !== 'string' || typeof body['signature'] !== 'string') {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      verified = verifySolanaSignIn({
        stored,
        signedMessageBase64: body['signed_message'],
        signatureBase64: body['signature'],
        solanaCaip2:
          this.runtime.config.NODE_ENV === 'production'
            ? NETWORKS.SOLANA_MAINNET
            : NETWORKS.SOLANA_DEVNET,
      });
    } else {
      if (typeof body['signature'] !== 'string') {
        throw new ApiDomainError(
          401,
          API_ERROR_CODES.siweInvalid,
          'Sign-in failed. Request a new sign-in message.',
        );
      }
      verified = await verifySuiSignIn({
        stored,
        signatureBase64: body['signature'],
        suiCaip2:
          this.runtime.config.NODE_ENV === 'production'
            ? NETWORKS.SUI_MAINNET
            : NETWORKS.SUI_TESTNET,
      });
    }

    const nowSec = Math.floor(Date.now() / 1000);
    let ttl = this.runtime.config.JWT_TTL_SECONDS;
    if (verified.expirationTime !== undefined) {
      const msgRemaining = Math.floor(verified.expirationTime.getTime() / 1000) - nowSec;
      if (msgRemaining < ttl) {
        ttl = Math.max(1, msgRemaining);
      }
    }
    const exp = nowSec + ttl;
    const jti = randomBytes(16).toString('base64url');

    const token = jwt.sign(
      {
        sub: verified.account,
        iss: this.runtime.config.JWT_ISSUER,
        aud: stored.origin,
        jti,
        ver: 2,
        wlt: verified.wallet,
        iat: nowSec,
        exp,
      },
      this.runtime.config.JWT_SECRET,
      { algorithm: 'HS256', noTimestamp: true },
    );

    const linked = await this.resolveMerchantWallet(
      verified.family,
      verified.chain,
      verified.address,
      verified.wallet,
    );

    return {
      token,
      token_type: 'Bearer',
      expires_at: formatUtcSeconds(new Date(exp * 1000)),
      account: verified.account,
      merchant: linked !== null
        ? {
            id: linked.merchant.id,
            display_name: linked.merchant.displayName,
            role: linked.wallet.role as Role,
          }
        : null,
    };
  }

  async logoutSession(jti: string, exp: number): Promise<void> {
    const remaining = Math.max(1, exp - Math.floor(Date.now() / 1000));
    try {
      await this.runtime.redis.set(`auth:revoked:${jti}`, '1', 'EX', remaining);
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Session revocation store unavailable.',
        { retryAfterSeconds: 5 },
      );
    }
  }

  /**
   * Resolves active wallet row matching `family`, `address`, and `verified_chain` rules (`AUTH-04`),
   * including EIP-7702 `0xef0100` designator fallback (`D-173`).
   */
  async resolveMerchantWallet(
    family: string,
    chain: string,
    storedAddress: string,
    walletKind: 'eoa' | 'contract',
  ): Promise<{ readonly wallet: MerchantWalletEntity; readonly merchant: MerchantEntity } | null> {
    const walletRow = await this.runtime.dataSource
      .getRepository(MerchantWalletEntity)
      .createQueryBuilder('w')
      .where('w.family = :family', { family })
      .andWhere('w.address = :address', { address: storedAddress })
      .andWhere('w.removed_at IS NULL')
      .getOne();

    if (walletRow === null) return null;

    if (walletRow.verifiedChain === null) {
      if (walletKind === 'contract') {
        // D-173: EOA that later delegated via EIP-7702 matches ONLY if bytecode begins with 0xef0100
        const is7702 = await this.isEip7702Delegated(chain, storedAddress);
        if (!is7702) return null;
      }
    } else if (walletKind !== 'contract' || walletRow.verifiedChain !== chain) {
      return null;
    }

    const merchant = await this.runtime.dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: walletRow.merchantId });
    if (merchant === null || merchant.status !== 'active') return null;

    return { wallet: walletRow, merchant };
  }

  private async isEip7702Delegated(chain: string, address: string): Promise<boolean> {
    const reader = this.runtime.getReader(chain) as Eip155Reader | undefined;
    if (reader === undefined) return false;
    try {
      const code = await reader.getCode(address);
      return (
        code.length >= 3 &&
        code[0] === EIP7702_DESIGNATOR_PREFIX[0] &&
        code[1] === EIP7702_DESIGNATOR_PREFIX[1] &&
        code[2] === EIP7702_DESIGNATOR_PREFIX[2]
      );
    } catch {
      return false;
    }
  }

  /**
   * Parses and verifies `Authorization: Bearer <token>` (API key or v2 JWT).
   * Returns `{ kind: 'anonymous' }` ONLY when no Authorization header is present.
   * Any invalid/expired/revoked credential throws `401 unauthorized` (never silently downgraded!).
   */
  async authenticateHeader(
    authHeader: string | undefined,
    originHeader: string | undefined,
  ): Promise<RequestAuth> {
    if (authHeader === undefined || authHeader.length === 0) {
      return { kind: 'anonymous' };
    }
    if (!authHeader.startsWith('Bearer ')) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.unauthorized,
        'Authorization header must use the Bearer scheme.',
      );
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (token.length === 0) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Empty Bearer token.');
    }

    // 1. Check API key shape (`zk_live_<8>_<32>` or `zk_test_<8>_<32>`)
    const keyMatch = API_KEY_RE.exec(token);
    if (keyMatch !== null && keyMatch[1] !== undefined && keyMatch[2] !== undefined) {
      return this.verifyApiKey(token, keyMatch[1] === 'test', keyMatch[2]);
    }

    // 2. Otherwise verify v2 HS256 JWT
    return this.verifySessionJwt(token, originHeader);
  }

  private async verifyApiKey(
    fullKey: string,
    isTestLiteral: boolean,
    prefix: string,
  ): Promise<RequestAuth> {
    const keyRow = await this.runtime.dataSource
      .getRepository(ApiKeyEntity)
      .createQueryBuilder('k')
      .where('k.prefix = :prefix', { prefix })
      .andWhere('k.revoked_at IS NULL')
      .getOne();

    if (keyRow === null || keyRow.testMode !== isTestLiteral) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Invalid API key.');
    }

    const candidateHash = createHash('sha256').update(fullKey, 'utf8').digest();
    if (
      candidateHash.length !== keyRow.secretHash.length ||
      !timingSafeEqual(candidateHash, keyRow.secretHash)
    ) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Invalid API key.');
    }

    const merchant = await this.runtime.dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: keyRow.merchantId });
    if (merchant === null || merchant.status !== 'active') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Merchant account is not active.');
    }

    // Throttled async `last_used_at` update (at most once per minute per key across all api instances)
    void this.runtime.dataSource
      .query(
        `UPDATE api_keys SET last_used_at = now()
         WHERE id = $1 AND (last_used_at IS NULL OR last_used_at < now() - interval '1 minute')`,
        [keyRow.id],
      )
      .catch(() => {
        // Non-fatal
      });

    return {
      kind: 'api_key',
      keyId: keyRow.id,
      prefix: keyRow.prefix,
      merchantId: keyRow.merchantId,
      scopes: keyRow.scopes as ApiKeyScope[],
      testMode: keyRow.testMode,
    };
  }

  private async verifySessionJwt(
    token: string,
    originHeader: string | undefined,
  ): Promise<RequestAuth> {
    let payload: SessionJwtPayload;
    try {
      const decoded = jwt.verify(token, this.runtime.config.JWT_SECRET, {
        algorithms: ['HS256'],
        issuer: this.runtime.config.JWT_ISSUER,
        clockTolerance: 30,
      });
      if (typeof decoded !== 'object') {
        throw new Error('non-object jwt');
      }
      payload = decoded;
    } catch {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Invalid or expired session token.');
    }

    if (
      payload.ver !== 2 ||
      typeof payload.sub !== 'string' ||
      typeof payload.aud !== 'string' ||
      payload.aud.length === 0 ||
      typeof payload.jti !== 'string' ||
      payload.jti.length === 0 ||
      typeof payload.exp !== 'number' ||
      (payload.wlt !== 'eoa' && payload.wlt !== 'contract')
    ) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Malformed session token.');
    }

    if (originHeader !== undefined && originHeader.length > 0 && originHeader !== payload.aud) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session origin mismatch.');
    }

    // Check Redis denylist (fail-closed `503` on Redis outage per `AUTH-02`)
    let revoked: string | null;
    try {
      revoked = await this.runtime.redis.get(`auth:revoked:${payload.jti}`);
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Session store temporarily unavailable.',
        { retryAfterSeconds: 5 },
      );
    }
    if (revoked !== null) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Session has been logged out.');
    }

    const parts = splitCaip10(payload.sub);
    if (parts === null) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Malformed session subject.');
    }
    let canonicalAddr: string;
    try {
      canonicalAddr = canonicalAccountAddress(parts.family, parts.address);
    } catch {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Malformed session address.');
    }
    if (canonicalAddr !== parts.address) {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Non-canonical session address.');
    }

    const linked = await this.resolveMerchantWallet(
      parts.family,
      parts.chain,
      canonicalAddr,
      payload.wlt,
    );

    return {
      kind: 'session',
      account: payload.sub,
      family: parts.family,
      address: canonicalAddr,
      wallet: payload.wlt,
      jti: payload.jti,
      exp: payload.exp,
      origin: payload.aud,
      merchantId: linked?.merchant.id ?? null,
      walletId: linked?.wallet.id ?? null,
      role: (linked?.wallet.role as Role | undefined) ?? null,
    };
  }

  /**
   * Step 1 of owner action signatures (`POST /v2/auth/actions`, `AUTH-04`).
   */
  async issueActionChallenge(
    auth: Extract<RequestAuth, { readonly kind: 'session' }>,
    action: string,
    rawParams: Record<string, unknown>,
  ): Promise<{ readonly nonce: string; readonly text: string; readonly expires_at: string }> {
    if (auth.merchantId === null || auth.role !== 'owner') {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.forbidden,
        'Owner wallet session required to issue action challenges.',
      );
    }
    if (!KNOWN_ACTIONS.has(action)) {
      throw new ApiDomainError(400, API_ERROR_CODES.invalidRequest, `Unknown action "${action}".`, {
        param: 'action',
      });
    }
    assertNoControlChars(rawParams, 'params');

    const merchant = await this.runtime.dataSource
      .getRepository(MerchantEntity)
      .findOneBy({ id: auth.merchantId });
    if (merchant === null) {
      throw new ApiDomainError(403, API_ERROR_CODES.noMerchant, 'Merchant account not found.');
    }

    const normalizedParams = this.normalizeActionParams(action, rawParams);
    const { hashHex } = hashCanonicalActionParams(normalizedParams);
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ACTION_NONCE_TTL_SECONDS * 1000);
    const nonce = generateSiweNonce();

    const text = buildActionSigningText({
      action,
      merchantDisplayName: merchant.displayName ?? 'Merchant',
      merchantId: merchant.id,
      origin: auth.origin,
      params: normalizedParams,
      nonce,
      issuedAt: now,
    });

    const stored: StoredActionChallenge = {
      merchantId: merchant.id,
      account: auth.account,
      family: auth.family,
      address: auth.address,
      action,
      params: normalizedParams,
      paramsHashHex: hashHex,
      origin: auth.origin,
      text,
    };

    try {
      await this.runtime.redis.set(
        `action:nonce:${nonce}`,
        JSON.stringify(stored),
        'EX',
        ACTION_NONCE_TTL_SECONDS,
        'NX',
      );
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Action signature store unavailable.',
        { retryAfterSeconds: 5 },
      );
    }

    return { nonce, text, expires_at: formatUtcSeconds(expiresAt) };
  }

  /**
   * Step 3 of owner action signatures: reads nonce + signature from body OR
   * `X-Zkpay-Action-Nonce` / `X-Zkpay-Action-Signature` headers (`DELETE` uses headers only),
   * burns nonce with `GETDEL`, checks binding + `paramsHash` + family signature.
   */
  async verifyAndConsumeAction(
    req: ZkpayRequest,
    expectedAction: string,
    rawRecomputedParams: Record<string, unknown>,
  ): Promise<VerifiedActionSignaturePayload> {
    if (req.auth.kind !== 'session' || req.auth.merchantId === null || req.auth.role !== 'owner') {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.forbidden,
        'Owner wallet session required for this action.',
      );
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const headerNonce = req.header('x-zkpay-action-nonce');
    const headerSig = req.header('x-zkpay-action-signature');
    const bodyNonce = typeof body['action_nonce'] === 'string' ? body['action_nonce'] : undefined;
    const bodySig =
      typeof body['action_signature'] === 'string' ? body['action_signature'] : undefined;

    const actionNonce = headerNonce ?? bodyNonce;
    const actionSignature = headerSig ?? bodySig;

    if (
      actionNonce === undefined ||
      actionNonce.length === 0 ||
      actionSignature === undefined ||
      actionSignature.length === 0
    ) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.actionSignatureRequired,
        'This action requires a fresh owner wallet action signature.',
      );
    }

    let rawStored: string | null;
    try {
      rawStored = await this.runtime.redis.getdel(`action:nonce:${actionNonce}`);
    } catch {
      throw new ApiDomainError(
        503,
        API_ERROR_CODES.serviceUnavailable,
        'Action signature store unavailable.',
        { retryAfterSeconds: 5 },
      );
    }
    if (rawStored === null) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.actionSignatureInvalid,
        'Action nonce is unknown, expired, or already used.',
      );
    }

    const stored = JSON.parse(rawStored) as StoredActionChallenge;
    const reqOrigin = req.header('origin');
    const normalizedParams = this.normalizeActionParams(expectedAction, rawRecomputedParams);
    const { hashBuffer, hashHex } = hashCanonicalActionParams(normalizedParams);

    if (
      stored.merchantId !== req.auth.merchantId ||
      stored.account !== req.auth.account ||
      stored.action !== expectedAction ||
      stored.origin !== req.auth.origin ||
      (reqOrigin !== undefined && reqOrigin.length > 0 && reqOrigin !== stored.origin) ||
      stored.paramsHashHex !== hashHex
    ) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.actionSignatureInvalid,
        'Action signature does not match this request or session.',
      );
    }

    const parts = splitCaip10(req.auth.account);
    const rpcUrl =
      parts !== null ? this.runtime.getPool(parts.chain)?.providers[0]?.url : undefined;

    const ok = await verifyFamilyTextSignature({
      family: stored.family,
      address: stored.address,
      text: stored.text,
      signature: actionSignature,
      ...(rpcUrl !== undefined ? { rpcUrl } : {}),
    });

    if (!ok) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.actionSignatureInvalid,
        'Action signature verification failed.',
      );
    }

    return {
      merchantId: stored.merchantId,
      account: stored.account,
      action: stored.action,
      params: normalizedParams,
      paramsHash: hashBuffer,
      origin: stored.origin,
      signedText: stored.text,
      signature: actionSignature,
    };
  }

  /** Helper to insert the audit row into `action_signatures` inside a transaction. */
  async recordActionSignature(
    manager: typeof this.runtime.dataSource.manager,
    payload: VerifiedActionSignaturePayload,
  ): Promise<ActionSignatureEntity> {
    return manager.getRepository(ActionSignatureEntity).save({
      merchantId: payload.merchantId,
      account: payload.account,
      action: payload.action,
      params: payload.params,
      paramsHash: payload.paramsHash,
      origin: payload.origin,
      signedText: payload.signedText,
      signature: payload.signature,
    });
  }

  normalizeActionParams(
    action: string,
    raw: Record<string, unknown>,
  ): Record<string, unknown> {
    assertNoControlChars(raw, 'params');

    if (action === 'api_key.create') {
      const scopes = Array.isArray(raw['scopes'])
        ? [...new Set((raw['scopes'] as unknown[]).map((s) => asText(s)))].sort()
        : [];
      return {
        name: asText(raw['name']).trim(),
        scopes,
        test_mode: Boolean(raw['test_mode']),
      };
    }

    if (action === 'wallet.link') {
      const family = asText(raw['family']);
      const address = canonicalAccountAddress(family, asText(raw['address']));
      return {
        family,
        address,
        role: asText(raw['role'], 'staff'),
      };
    }

    if (action === 'wallet.remove') {
      return { wallet_id: asText(raw['wallet_id']) };
    }

    if (action === 'merchant.alert_email') {
      return {
        alert_email:
          typeof raw['alert_email'] === 'string' && raw['alert_email'].trim().length > 0
            ? raw['alert_email'].trim()
            : null,
      };
    }

    if (action === 'webhook_endpoint.create') {
      const out: Record<string, unknown> = { url: asText(raw['url']) };
      if (Array.isArray(raw['types'])) {
        out['types'] = [...new Set((raw['types'] as unknown[]).map((t) => asText(t)))].sort();
      }
      if (raw['envelope_version'] !== undefined) {
        out['envelope_version'] = Number(raw['envelope_version']);
      }
      return out;
    }

    if (action === 'webhook_endpoint.update') {
      const out: Record<string, unknown> = { endpoint_id: asText(raw['endpoint_id']) };
      if (raw['url'] !== undefined) out['url'] = asText(raw['url']);
      if (raw['types'] !== undefined) {
        out['types'] = Array.isArray(raw['types'])
          ? [...new Set((raw['types'] as unknown[]).map((t) => asText(t)))].sort()
          : null;
      }
      if (raw['envelope_version'] !== undefined) {
        out['envelope_version'] = Number(raw['envelope_version']);
      }
      return out;
    }

    if (action === 'webhook_endpoint.enable' || action === 'webhook_endpoint.delete') {
      return { endpoint_id: asText(raw['endpoint_id']) };
    }

    if (action === 'destination.set') {
      return {
        family: asText(raw['family']),
        destination: asText(raw['destination']),
        replaces: typeof raw['replaces'] === 'string' ? raw['replaces'] : null,
      };
    }

    if (action === 'destination.retire') {
      return { destination_id: asText(raw['destination_id']) };
    }

    if (action === 'onboarding.setup') {
      const dests = Array.isArray(raw['destinations'])
        ? (raw['destinations'] as Array<{ family?: unknown; destination?: unknown }>)
            .map((d) => ({
              family: asText(d.family),
              destination: asText(d.destination),
            }))
            .sort((a, b) => a.family.localeCompare(b.family))
        : [];
      return {
        destinations: dests,
        create_starter_keys: Boolean(raw['create_starter_keys']),
      };
    }

    return { ...raw };
  }
}
