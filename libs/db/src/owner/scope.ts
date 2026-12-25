declare const OWNER_SCOPE_BRAND: unique symbol;

export type OwnerRole = 'owner' | 'staff';
export type OwnerVia = 'session' | 'api_key';

/** Whose rows a query may touch. Only the auth guard may build one, from a checked credential. */
export interface OwnerScope {
  readonly [OWNER_SCOPE_BRAND]: true;
  readonly merchantId: string;
  readonly role: OwnerRole | null;
  readonly via: OwnerVia;
  readonly testMode: boolean | null;
}

export function createOwnerScope(input: {
  readonly merchantId: string;
  readonly role: OwnerRole | null;
  readonly via: OwnerVia;
  readonly testMode?: boolean | null;
}): OwnerScope {
  if (input.merchantId.length === 0) {
    throw new RangeError('OwnerScope requires a non-empty merchantId');
  }
  const testMode =
    input.via === 'api_key' ? Boolean(input.testMode) : (input.testMode ?? null);
  return {
    merchantId: input.merchantId,
    role: input.role,
    via: input.via,
    testMode,
  } as OwnerScope;
}

export function effectiveLivemodeFilter(
  scope: OwnerScope,
  requestedLivemode?: boolean,
): boolean | undefined {
  if (scope.via === 'api_key') {
    return scope.testMode !== true;
  }
  return requestedLivemode;
}
