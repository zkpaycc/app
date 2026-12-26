import { timingSafeEqual } from 'node:crypto';
import { findApiKeyByPrefix, recordApiKeyUse, type UsableApiKey } from '@app/db';
import { canonicalAccountAddress, familyFromNetwork } from '@app/domain';
import { Inject, Injectable } from '@nestjs/common';
import { bestEffort } from '../common/best-effort.js';
import type { ApiKeyAuth, ApiKeyScope, RequestAuth, Role, SessionAuth } from '../common/http.types.js';
import { failClosed, unauthorized } from '../common/refusals.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { hashApiKey, parseApiKey, type ParsedApiKey } from './api-key-token.js';
import { readSessionToken, revokedSessionKey } from './session-token.js';
import { chainOfAccount, findMerchantOfWallet } from './wallet-member.js';

const BEARER = 'Bearer ';
const KEY_USE_REFRESH_MS = 60_000;

@Injectable()
export class CredentialsService {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  /** A caller with a bad credential is refused, and never served as if they had sent none. */
  async authenticate(
    authorization: string | undefined,
    origin: string | undefined,
  ): Promise<RequestAuth> {
    if (authorization === undefined || authorization.length === 0) return { kind: 'anonymous' };
    if (!authorization.startsWith(BEARER)) {
      throw unauthorized('Send the token as "Authorization: Bearer <token>".');
    }
    const token = authorization.slice(BEARER.length).trim();
    const parsed = parseApiKey(token);
    return parsed === null
      ? this.authenticateSession(token, origin)
      : this.authenticateKey(token, parsed);
  }

  private async authenticateKey(
    fullKey: string,
    { prefix, testMode }: ParsedApiKey,
  ): Promise<ApiKeyAuth> {
    const key = await findApiKeyByPrefix(this.runtime.dataSource.manager, prefix);
    const isGenuine =
      key?.testMode === testMode && timingSafeEqual(hashApiKey(fullKey), key.secretHash);
    if (!isGenuine) throw unauthorized('This API key is unknown or was revoked.');

    await this.recordUse(key);
    return {
      kind: 'api_key',
      keyId: key.id,
      prefix,
      merchantId: key.merchantId,
      scopes: key.scopes as ApiKeyScope[],
      testMode,
    };
  }

  private async recordUse({ id, lastUsedAt }: UsableApiKey): Promise<void> {
    if (Date.now() - (lastUsedAt?.getTime() ?? 0) < KEY_USE_REFRESH_MS) return;
    await bestEffort('record_api_key_use', () =>
      recordApiKeyUse(this.runtime.dataSource.manager, id),
    );
  }

  private async authenticateSession(
    token: string,
    origin: string | undefined,
  ): Promise<SessionAuth> {
    const claims = readSessionToken(token, this.runtime.config);
    if (claims === null) throw unauthorized('This session is not valid or has expired. Sign in again.');
    if (origin !== undefined && origin.length > 0 && origin !== claims.aud) {
      throw unauthorized('This session belongs to another site.');
    }
    const isRevoked = await failClosed(() =>
      this.runtime.redis.exists(revokedSessionKey(claims.jti)),
    );
    if (isRevoked !== 0) throw unauthorized('This session was signed out. Sign in again.');

    const signedIn = { ...parseAccount(claims.sub), wallet: claims.wlt };
    const member = await findMerchantOfWallet(signedIn, this.runtime);
    return {
      kind: 'session',
      account: claims.sub,
      family: signedIn.family,
      address: signedIn.address,
      wallet: claims.wlt,
      jti: claims.jti,
      exp: claims.exp,
      origin: claims.aud,
      merchantId: member?.merchantId ?? null,
      walletId: member?.walletId ?? null,
      role: (member?.role as Role | undefined) ?? null,
    };
  }
}

function parseAccount(account: string): {
  readonly family: string;
  readonly chain: string;
  readonly address: string;
} {
  const chain = chainOfAccount(account);
  const family = familyFromNetwork(chain);
  const address = account.slice(chain.length + 1);
  if (!isCanonicalAddress(family, address)) {
    throw unauthorized('This session is not valid or has expired. Sign in again.');
  }
  return { family, chain, address };
}

function isCanonicalAddress(family: string, address: string): boolean {
  try {
    return canonicalAccountAddress(family, address) === address;
  } catch {
    return false;
  }
}
