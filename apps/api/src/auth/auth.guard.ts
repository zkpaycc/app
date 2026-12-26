import { Injectable, type CanActivate, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { ApiKeyScope, RequestAuth, ZkpayRequest } from '../common/http.types.js';
import { forbidden, noMerchant, unauthorized } from '../common/refusals.js';
import { CredentialsService } from './credentials.service.js';
import { AUTH_ACCESS_META_KEY, AUTH_SCOPES_META_KEY, type RouteAccessMeta } from './decorators.js';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly credentials: CredentialsService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const targets = [context.getHandler(), context.getClass()];
    const access = this.reflector.getAllAndOverride<RouteAccessMeta | undefined>(
      AUTH_ACCESS_META_KEY,
      targets,
    );
    if (access === undefined) throw new Error('This route does not say who may call it');
    const scopes = this.reflector.getAllAndOverride<readonly ApiKeyScope[] | undefined>(
      AUTH_SCOPES_META_KEY,
      targets,
    );

    const req = context.switchToHttp().getRequest<ZkpayRequest>();
    req.auth = await this.credentials.authenticate(
      req.header('authorization'),
      req.header('origin'),
    );
    assertMayCall(req.auth, access, scopes ?? []);
    return true;
  }
}

function assertMayCall(
  auth: RequestAuth,
  access: RouteAccessMeta,
  scopes: readonly ApiKeyScope[],
): void {
  if (auth.kind === 'api_key') {
    assertKeyMayCall(auth.scopes, access, scopes);
    return;
  }
  if (access.mode === 'public') return;
  if (auth.kind === 'anonymous') throw unauthorized('This route needs a sign-in.');
  if (access.mode === 'session') return;
  if (auth.role === null) throw noMerchant();
  if (!access.roles.includes(auth.role)) {
    throw forbidden(`Only ${access.roles.join(' or ')} may do this.`, { required: access.roles });
  }
}

function assertKeyMayCall(
  granted: readonly ApiKeyScope[],
  access: RouteAccessMeta,
  required: readonly ApiKeyScope[],
): void {
  if (access.mode !== 'public' && required.length === 0) {
    throw forbidden('An API key cannot do this. Sign in with a wallet.');
  }
  const missing = required.filter((scope) => !granted.includes(scope));
  if (missing.length > 0) {
    throw forbidden(`This API key needs the scope ${missing.join(', ')}.`, { required: missing });
  }
}
