import { createOwnerScope, type OwnerScope } from '@app/db';
import {
  SetMetadata,
  applyDecorators,
  createParamDecorator,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiHeader, ApiResponse, ApiSecurity } from '#openapi-decorators';
import type {
  ApiKeyScope,
  RequestAuth,
  Role,
  SessionAuth,
  ZkpayRequest,
} from '../common/http.types.js';
import { noMerchant, unauthorized } from '../common/refusals.js';
import { ApiErrorEnvelopeDto } from '../openapi/errors.dto.js';
import { SIGNED_CHANGE } from '../openapi/examples.dto.js';

export const AUTH_ACCESS_META_KEY = 'zkpay:auth:access';
export const AUTH_SCOPES_META_KEY = 'zkpay:auth:scopes';

export type RouteAccessMeta =
  | { readonly mode: 'public' }
  | { readonly mode: 'session' }
  | { readonly mode: 'owner'; readonly roles: readonly Role[] };

export const Public = (): MethodDecorator & ClassDecorator =>
  SetMetadata(AUTH_ACCESS_META_KEY, { mode: 'public' } satisfies RouteAccessMeta);

export const Session = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(AUTH_ACCESS_META_KEY, { mode: 'session' } satisfies RouteAccessMeta),
    ApiSecurity('session'),
  );

export const ApiNeedsAccount = (): MethodDecorator & ClassDecorator =>
  ApiResponse({
    status: 403,
    type: ApiErrorEnvelopeDto,
    description:
      '`no_merchant`: the wallet that signed in has no account yet. `forbidden`: the API key or the role of the wallet does not allow this.',
  });

export const Owner = (...roles: readonly [Role, ...Role[]]): MethodDecorator & ClassDecorator =>
  applyDecorators(
    SetMetadata(AUTH_ACCESS_META_KEY, { mode: 'owner', roles } satisfies RouteAccessMeta),
    // OpenAPI reads a list of roles as "all of them", so only a single one can be named.
    ApiSecurity('session', roles.length === 1 ? [...roles] : []),
    ApiNeedsAccount(),
  );

export const Scopes = (...scopes: ApiKeyScope[]): MethodDecorator & ClassDecorator =>
  applyDecorators(SetMetadata(AUTH_SCOPES_META_KEY, scopes), ApiSecurity('apiKey', scopes));

export const OptionalAuth = (scope: ApiKeyScope): MethodDecorator & ClassDecorator =>
  applyDecorators(Public(), ApiSecurity({}), Scopes(scope), ApiSecurity('session'));

export const OWNER_SIGNS = 'The owner wallet has to sign this change, see `POST /v2/auth/actions`.';

export const ActionSignatureHeaders = (): MethodDecorator & ClassDecorator =>
  applyDecorators(
    ApiHeader({
      name: 'x-zkpay-action-nonce',
      required: true,
      description: 'The `nonce` from `POST /v2/auth/actions`.',
      schema: { type: 'string', example: SIGNED_CHANGE.nonce },
    }),
    ApiHeader({
      name: 'x-zkpay-action-signature',
      required: true,
      description: "The owner wallet's signature of the `text` from `POST /v2/auth/actions`.",
      schema: { type: 'string', example: SIGNED_CHANGE.signature },
    }),
  );

export const CurrentScope = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  requireOwnerScope(context.switchToHttp().getRequest<ZkpayRequest>()),
);

export const CurrentSession = createParamDecorator((_data: unknown, context: ExecutionContext) =>
  requireSession(context.switchToHttp().getRequest<ZkpayRequest>()),
);

export function tryGetOwnerScope({ auth }: { readonly auth: RequestAuth }): OwnerScope | null {
  switch (auth.kind) {
    case 'anonymous':
      return null;
    case 'api_key':
      return createOwnerScope({
        merchantId: auth.merchantId,
        role: null,
        via: 'api_key',
        testMode: auth.testMode,
      });
    case 'session':
      return auth.merchantId === null
        ? null
        : createOwnerScope({ merchantId: auth.merchantId, role: auth.role, via: 'session' });
  }
}

export function requireOwnerScope(req: { readonly auth: RequestAuth }): OwnerScope {
  const scope = tryGetOwnerScope(req);
  if (scope !== null) return scope;
  throw req.auth.kind === 'session' ? noMerchant() : unauthorized('This route needs a sign-in.');
}

export function requireSession({ auth }: { readonly auth: RequestAuth }): SessionAuth {
  if (auth.kind === 'session') return auth;
  throw unauthorized('This route needs a wallet sign-in.');
}
