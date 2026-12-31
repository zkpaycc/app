import { CHAIN_FAMILIES, type ChainFamilyDriver, type StoredSignInNonce } from '@app/chain';
import { API_ERROR_CODES, ApiDomainError, BACKEND_FAMILIES, formatUtcSeconds } from '@app/domain';
import { Inject, Injectable } from '@nestjs/common';
import type { SessionAuth } from '../common/http.types.js';
import { invalidRequest } from '../common/input.js';
import { generateChallengeNonce, keepOnce, takeOnce } from '../common/one-time.js';
import { failClosed } from '../common/refusals.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import { revokedSessionKey, signSessionToken } from './session-token.js';
import { findMerchantOfWallet } from './wallet-member.js';

const NONCE_TTL_SECONDS = 300;
const NONCES_PER_10_SECONDS = 10;
const [DEFAULT_FAMILY] = BACKEND_FAMILIES;

@Injectable()
export class SignInService {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  async issueNonce(asked: {
    readonly family: string | undefined;
    readonly origin: string | undefined;
    readonly address: string | undefined;
    readonly ipHash: Buffer;
  }) {
    await this.runtime.enforceRateLimit({
      key: `rl:auth:nonce:ip:${asked.ipHash.toString('hex')}`,
      limit: NONCES_PER_10_SECONDS,
      windowSeconds: 10,
      failClosed: true,
    });
    const { auth } = requireFamily(asked.family);
    const { config, registry, redis } = this.runtime;
    const origin = parseOrigin(asked.origin, config.NODE_ENV);
    const nonce = generateChallengeNonce();
    const now = new Date();
    const { stored, responseExtra } = auth.issueSignInChallenge({
      nonce,
      origin,
      domain: new URL(origin).host,
      issuedAtIso: formatUtcSeconds(now),
      nowMs: now.getTime(),
      ...(asked.address === undefined ? {} : { address: asked.address }),
      nodeEnv: config.NODE_ENV,
      registry: registry.client,
    });
    await keepOnce(redis, nonceKey(nonce), stored, NONCE_TTL_SECONDS);
    return {
      nonce,
      expires_at: formatUtcSeconds(new Date(now.getTime() + NONCE_TTL_SECONDS * 1_000)),
      ...responseExtra,
    };
  }

  async createSession(body: Readonly<Record<string, unknown>> & { readonly family?: string | undefined }) {
    const { family, auth } = requireFamily(body.family);
    const { config, registry, redis } = this.runtime;
    const nonce = auth.extractSignInNonce(body);

    // Taken before the signature is checked, so that nobody can try twice with one nonce.
    const stored = (await takeOnce(redis, nonceKey(nonce))) as StoredSignInNonce | null;
    if (stored?.family !== family) {
      throw new ApiDomainError(
        401,
        API_ERROR_CODES.siweInvalid,
        'Sign-in failed. Request a new sign-in message.',
      );
    }
    const wallet = await auth.verifySignIn({
      stored,
      nonce,
      body,
      nodeEnv: config.NODE_ENV,
      registry: registry.client,
      getPool: (network) => this.runtime.getPool(network),
    });

    const { token, expiresAt } = signSessionToken(
      { sub: wallet.account, aud: stored.origin, wlt: wallet.wallet },
      wallet.expirationTime,
      config,
    );
    const member = await findMerchantOfWallet(wallet, this.runtime);
    return {
      token,
      token_type: 'Bearer' as const,
      expires_at: formatUtcSeconds(expiresAt),
      account: wallet.account,
      merchant:
        member === null
          ? null
          : { id: member.merchantId, display_name: member.displayName, role: member.role },
    };
  }

  async endSession({ jti, exp }: Pick<SessionAuth, 'jti' | 'exp'>): Promise<void> {
    const secondsLeft = Math.max(1, exp - Math.floor(Date.now() / 1_000));
    await failClosed(() =>
      this.runtime.redis.set(revokedSessionKey(jti), '1', 'EX', secondsLeft),
    );
  }
}

function nonceKey(nonce: string): string {
  return `siwe:nonce:${nonce}`;
}

function requireFamily(family: string = DEFAULT_FAMILY): ChainFamilyDriver {
  const driver = CHAIN_FAMILIES.get(family);
  if (driver !== undefined) return driver;
  throw new ApiDomainError(
    422,
    API_ERROR_CODES.unsupportedFamily,
    `A "${family}" wallet cannot sign in yet.`,
    { param: 'family' },
  );
}

function parseOrigin(text: string | undefined, nodeEnv: string): string {
  const url = URL.parse(text ?? '');
  const isLocal =
    nodeEnv !== 'production' &&
    url?.protocol === 'http:' &&
    ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url === null || (url.protocol !== 'https:' && !isLocal)) {
    throw invalidRequest(
      'origin must be the https address of your site. Browsers send it on their own.',
      'origin',
    );
  }
  return url.origin;
}
