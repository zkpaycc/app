import { getOwnerMerchant, type SignedAction } from '@app/db';
import { API_ERROR_CODES, ApiDomainError, formatUtcSeconds } from '@app/domain';
import { Inject, Injectable } from '@nestjs/common';
import { generateSiweNonce } from 'viem/siwe';
import type { ZkpayRequest } from '../common/http.types.js';
import { keepOnce, takeOnce } from '../common/one-time.js';
import { API_RUNTIME_TOKEN, type ApiRuntimeService } from '../runtime/api-runtime.service.js';
import type { ActionParams } from './actions/action.js';
import { canonicalizeParams } from './actions/canonical-params.js';
import { OWNER_ACTIONS, type OwnerActionName } from './actions/index.js';
import { buildSigningText } from './actions/signing-text.js';
import { requireOwnerScope, requireSession } from './decorators.js';
import { isSignedByWallet } from './wallet-signature.js';

const CHALLENGE_TTL_SECONDS = 300;

interface StoredChallenge {
  readonly merchantId: string;
  readonly account: string;
  readonly action: string;
  readonly origin: string;
  readonly paramsHash: string;
  readonly text: string;
}

export interface ActionChallenge {
  readonly nonce: string;
  readonly text: string;
  readonly expires_at: string;
}

@Injectable()
export class OwnerActionsService {
  constructor(@Inject(API_RUNTIME_TOKEN) private readonly runtime: ApiRuntimeService) {}

  async issueChallenge(
    req: ZkpayRequest,
    action: OwnerActionName,
    params: unknown,
  ): Promise<ActionChallenge> {
    const scope = requireOwnerScope(req);
    const { account, origin } = requireSession(req);
    const described = await OWNER_ACTIONS[action].describe(params, scope, this.runtime);
    const merchant = await getOwnerMerchant(this.runtime.dataSource.manager, scope);

    const nonce = generateSiweNonce();
    const issuedAt = new Date();
    const text = buildSigningText({ ...described, merchant, origin, nonce, issuedAt });
    const challenge: StoredChallenge = {
      merchantId: merchant.id,
      account,
      action,
      origin,
      paramsHash: canonicalizeParams(described.params).paramsHash.toString('hex'),
      text,
    };
    await keepOnce(this.runtime.redis, challengeKey(nonce), challenge, CHALLENGE_TTL_SECONDS);
    return {
      nonce,
      text,
      expires_at: formatUtcSeconds(new Date(issuedAt.getTime() + CHALLENGE_TTL_SECONDS * 1_000)),
    };
  }

  /** Call it after every other check, because a signature works once. */
  async verifyAndConsumeAction(
    req: ZkpayRequest,
    action: OwnerActionName,
    params: ActionParams,
  ): Promise<SignedAction> {
    const { merchantId } = requireOwnerScope(req);
    const session = requireSession(req);
    const { nonce, signature } = readActionSignature(req);

    const challenge = (await takeOnce(
      this.runtime.redis,
      challengeKey(nonce),
    )) as StoredChallenge | null;
    if (challenge === null) {
      throw invalidSignature('This signature was already used or has expired. Ask for a new text.');
    }
    const canonical = canonicalizeParams(params);
    const isForThisRequest =
      challenge.merchantId === merchantId &&
      challenge.account === session.account &&
      challenge.action === action &&
      challenge.origin === session.origin &&
      challenge.paramsHash === canonical.paramsHash.toString('hex');
    if (!isForThisRequest) throw invalidSignature('The owner signed something else than this.');
    if (!(await isSignedByWallet(session, challenge.text, signature, this.runtime))) {
      throw invalidSignature('The signature is not from the owner wallet.');
    }

    return {
      merchantId,
      account: session.account,
      action,
      ...canonical,
      origin: challenge.origin,
      signedText: challenge.text,
      signature,
    };
  }
}

function challengeKey(nonce: string): string {
  return `action:nonce:${nonce}`;
}

/** DELETE requests send the signature in headers, because proxies may drop the body of a DELETE. */
function readActionSignature(req: ZkpayRequest): {
  readonly nonce: string;
  readonly signature: string;
} {
  const body = (req.body ?? {}) as Readonly<Record<string, unknown>>;
  const nonce = req.header('x-zkpay-action-nonce') ?? body['action_nonce'];
  const signature = req.header('x-zkpay-action-signature') ?? body['action_signature'];
  if (typeof nonce !== 'string' || typeof signature !== 'string' || !nonce || !signature) {
    throw new ApiDomainError(
      403,
      API_ERROR_CODES.actionSignatureRequired,
      'The owner wallet has to sign this change. Get the text from POST /v2/auth/actions.',
    );
  }
  return { nonce, signature };
}

function invalidSignature(message: string): ApiDomainError {
  return new ApiDomainError(403, API_ERROR_CODES.actionSignatureInvalid, message);
}
