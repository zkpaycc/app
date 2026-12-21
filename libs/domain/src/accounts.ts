import { getFamilySpec, getProtocolFallback } from './families/index.js';

/**
 * Converts a wallet address to the single canonical stored form per family (`05-backend/auth.md`),
 * delegating to the registered `BackendFamilySpec` (with open protocol fallback for unlaunched families).
 */
export function canonicalAccountAddress(family: string, input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`Empty address for family "${family}"`);
  }

  const spec = getFamilySpec(family);
  if (spec !== undefined) {
    return spec.canonicalAccountAddress(trimmed);
  }

  const fallback = getProtocolFallback(family);
  if (fallback?.canonicalAccountAddress !== undefined) {
    return fallback.canonicalAccountAddress(trimmed);
  }

  return trimmed;
}

/**
 * Formats a stored canonical address in the family's display form (e.g. checksummed display).
 */
export function formatAccountDisplay(family: string, stored: string): string {
  const spec = getFamilySpec(family);
  if (spec !== undefined) {
    return spec.formatAccountDisplay(stored);
  }
  return stored;
}

/**
 * Formats raw protocol bytes (`anchor`, `destination`, `deposit_bytes`) into the family's
 * canonical display string for CAIP-10 / API projections.
 */
export function formatFamilyRawBytes(family: string, raw: Uint8Array): string {
  const spec = getFamilySpec(family);
  if (spec !== undefined) {
    return spec.formatRawBytes(raw);
  }

  const fallback = getProtocolFallback(family);
  if (fallback?.formatRawBytes !== undefined) {
    return fallback.formatRawBytes(raw);
  }

  return `0x${Buffer.from(raw).toString('hex')}`;
}

/**
 * RFC 8785 JSON Canonicalization Scheme (JCS) over JSON primitives, arrays, and objects
 * used to compute deterministic `params_hash` for owner action signatures (`AUTH-04`).
 * Keys are sorted by UTF-16 code units (standard JS `<` / `>` comparison per RFC 8785).
 */
export function canonicalizeJcs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError('Non-finite numbers are not valid in JCS');
    }
    return Object.is(value, -0) ? '0' : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJcs(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const keys = Object.keys(obj)
      .filter((k) => obj[k] !== undefined)
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJcs(obj[k])}`).join(',')}}`;
  }
  throw new RangeError(`Unsupported value type "${typeof value}" in JCS`);
}
