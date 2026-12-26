import type { OwnerScope } from '@app/db';
import { requireOwnerScope } from '../auth/decorators.js';
import type { RequestAuth, ZkpayRequest } from '../common/http.types.js';

export interface Registrant {
  readonly scope: OwnerScope | null;
  readonly via: string;
  readonly ipHash: Buffer;
}

export function registrantOf({
  auth,
  clientIpHash: ipHash,
}: Pick<ZkpayRequest, 'auth' | 'clientIpHash'>): Registrant {
  const scope = auth.kind === 'anonymous' ? null : requireOwnerScope({ auth });
  return { scope, via: nameOf(auth), ipHash };
}

function nameOf(auth: RequestAuth): string {
  switch (auth.kind) {
    case 'api_key':
      return `api_key:${auth.prefix}`;
    case 'session':
      return `session:${auth.account}`;
    case 'anonymous':
      return 'anonymous';
  }
}
