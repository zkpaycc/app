declare const OWNER_SCOPE_BRAND: unique symbol;

/** Only the auth guard may build one, from a checked credential. */
export interface OwnerScope {
  readonly [OWNER_SCOPE_BRAND]: true;
  readonly merchantId: string;
  readonly testMode: boolean | null;
}

export function createOwnerScope(input: {
  readonly merchantId: string;
  readonly via: 'session' | 'api_key';
  readonly testMode?: boolean | null;
}): OwnerScope {
  if (input.merchantId.length === 0) {
    throw new RangeError('OwnerScope requires a non-empty merchantId');
  }
  const testMode =
    input.via === 'api_key' ? Boolean(input.testMode) : (input.testMode ?? null);
  return { merchantId: input.merchantId, testMode } as OwnerScope;
}
