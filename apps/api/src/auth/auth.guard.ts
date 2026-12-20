import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { API_ERROR_CODES, ApiDomainError } from '@app/domain';
import type { ApiKeyScope, ZkpayRequest } from '../common/http.types.js';
import { AuthService } from './auth.service.js';
import {
  AUTH_ACCESS_META_KEY,
  AUTH_SCOPES_META_KEY,
  type RouteAccessMeta,
} from './decorators.js';

/**
 * Global v2 authorization guard (`AUTH-02`, `AUTH-03`, `AUTH-04`):
 * - Every route must carry `@Public()`, `@Session()`, or `@Owner(...)` (verified by DiscoveryService test!).
 * - Never downgrades a bad/expired Bearer credential to anonymous (`401 unauthorized`).
 * - Enforces roles and `@Scopes(...)` strictly.
 */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly authService: AuthService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<ZkpayRequest>();
    const access = this.reflector.getAllAndOverride<RouteAccessMeta | undefined>(
      AUTH_ACCESS_META_KEY,
      [context.getHandler(), context.getClass()],
    );
    const allowedScopes = this.reflector.getAllAndOverride<readonly ApiKeyScope[] | undefined>(
      AUTH_SCOPES_META_KEY,
      [context.getHandler(), context.getClass()],
    );

    if (access === undefined) {
      throw new ApiDomainError(
        500,
        API_ERROR_CODES.internalError,
        'Route is missing an authorization decorator.',
      );
    }

    // Always authenticate any provided Bearer header even on `@Public()` routes
    req.auth = await this.authService.authenticateHeader(
      req.header('authorization'),
      req.header('origin'),
    );

    if (access.mode === 'public') {
      // If an API key was provided on a `@Public()` route that declares `@Scopes` (e.g. POST /v2/payments),
      // enforce that the key has the required scope rather than ignoring it.
      if (req.auth.kind === 'api_key' && allowedScopes !== undefined && allowedScopes.length > 0) {
        const keyScopes = req.auth.scopes;
        const missing = allowedScopes.filter((s) => !keyScopes.includes(s));
        if (missing.length > 0) {
          throw new ApiDomainError(
            403,
            API_ERROR_CODES.forbidden,
            `API key lacks required scope: ${missing.join(', ')}.`,
            { details: { required: missing } },
          );
        }
      }
      return true;
    }

    if (access.mode === 'session') {
      if (req.auth.kind !== 'session') {
        if (req.auth.kind === 'api_key') {
          throw new ApiDomainError(
            403,
            API_ERROR_CODES.forbidden,
            'API keys cannot call this route; use a wallet session.',
          );
        }
        throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Wallet session required.');
      }
      return true;
    }

    // access.mode === 'owner'
    if (req.auth.kind === 'anonymous') {
      throw new ApiDomainError(401, API_ERROR_CODES.unauthorized, 'Authentication required.');
    }

    if (req.auth.kind === 'api_key') {
      if (allowedScopes === undefined || allowedScopes.length === 0) {
        throw new ApiDomainError(
          403,
          API_ERROR_CODES.forbidden,
          'API keys cannot access this route.',
        );
      }
      const keyScopes = req.auth.scopes;
      const missing = allowedScopes.filter((s) => !keyScopes.includes(s));
      if (missing.length > 0) {
        throw new ApiDomainError(
          403,
          API_ERROR_CODES.forbidden,
          `API key lacks required scope: ${missing.join(', ')}.`,
          { details: { required: missing } },
        );
      }
      return true;
    }

    // Session caller on `@Owner(...roles)`
    if (req.auth.merchantId === null || req.auth.role === null) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.noMerchant,
        'This wallet has no linked merchant account.',
      );
    }
    if (!access.roles.includes(req.auth.role)) {
      throw new ApiDomainError(
        403,
        API_ERROR_CODES.forbidden,
        `Role "${req.auth.role}" is not permitted on this route.`,
        { details: { required: access.roles } },
      );
    }
    return true;
  }
}
