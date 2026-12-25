import { applyDecorators, SetMetadata } from '@nestjs/common';
import { createOwnerScope, type OwnerScope } from '@app/db';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import { ApiHeader, ApiSecurity } from '#openapi-decorators';
import type { ApiKeyScope, Role, ZkpayRequest } from '../common/http.types.js';

export const AUTH_ACCESS_META_KEY = 'zkpay:auth:access';
export const AUTH_SCOPES_META_KEY = 'zkpay:auth:scopes';

export type RouteAccessMeta =
  | { readonly mode: 'public' }
  | { readonly mode: 'session' }
  | { readonly mode: 'owner'; readonly roles: readonly Role[] };

/** Anyone may call the route (a bad Bearer credential is still rejected with 401). */
export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(AUTH_ACCESS_META_KEY, { mode: 'public' } satisfies RouteAccessMeta);

/** Any valid v2 session (with or without a merchant account); never API keys. */
export const Session = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(AUTH_ACCESS_META_KEY, { mode: 'session' } satisfies RouteAccessMeta),
    ApiSecurity('session'),
  );

/** Authenticated merchant session holding one of `roles` (or an API key if `@Scopes` is also set). */
export const Owner = (...roles: Role[]): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(AUTH_ACCESS_META_KEY, {
      mode: 'owner',
      roles: roles.length > 0 ? roles : (['owner', 'staff'] as const),
    } satisfies RouteAccessMeta),
    // OpenAPI reads a list of roles as "all of them", so only a single one can be named.
    ApiSecurity('session', roles.length === 1 ? roles : []),
  );

/** Allows API keys carrying EVERY listed scope alongside `@Owner` (or `@Public`). */
export const Scopes = (...scopes: ApiKeyScope[]): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(AUTH_SCOPES_META_KEY, scopes), ApiSecurity('apiKey', scopes));

/** Anyone may call the route. A session, or an API key with `scope`, is used when it is sent. */
export const OptionalAuth = (scope: ApiKeyScope): MethodDecorator & ClassDecorator =>
  applyDecorators(Public(), ApiSecurity({}), Scopes(scope), ApiSecurity('session'));

/** Documents the owner's action signature on a route that has no body to carry it. */
export const ActionSignatureHeaders = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    ApiHeader({
      name: 'x-zkpay-action-nonce',
      required: true,
      description: 'The `nonce` that `POST /v2/auth/actions` gives you',
    }),
    ApiHeader({
      name: 'x-zkpay-action-signature',
      required: true,
      description: "The owner wallet's signature of the `text` that `POST /v2/auth/actions` gives you",
    }),
  );

/**
 * Extracts a branded `OwnerScope` from a verified request (`AUTH-03`).
 * Returns `null` if the caller is anonymous or has no merchant account.
 */
export function tryGetOwnerScope(req: ZkpayRequest): OwnerScope | null {
  if (req.auth.kind === 'api_key') {
    return createOwnerScope({
      merchantId: req.auth.merchantId,
      role: null,
      via: 'api_key',
      testMode: req.auth.testMode,
    });
  }
  if (req.auth.kind === 'session' && req.auth.merchantId !== null) {
    return createOwnerScope({
      merchantId: req.auth.merchantId,
      role: req.auth.role,
      via: 'session',
      testMode: null,
    });
  }
  return null;
}

/**
 * Requires a branded `OwnerScope`, throwing `401` / `403 no_merchant` if absent.
 */
export function requireOwnerScope(req: ZkpayRequest): OwnerScope {
  const scope = tryGetOwnerScope(req);
  if (scope === null) {
    if (req.auth.kind === 'session') {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.noMerchant,
        'This wallet has no linked merchant account.',
      );
    }
    throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Authentication required.');
  }
  return scope;
}
