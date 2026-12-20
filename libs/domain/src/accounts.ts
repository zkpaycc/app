import { formatEip55Address, parseEip55Address } from '@zkpay/family-evm';
import { formatSolanaAddress, parseSolanaAddress } from '@zkpay/family-solana';
import { formatSuiAddress, parseSuiAddress } from '@zkpay/family-sui';

/**
 * Converts a wallet address to the single canonical stored form per family (`05-backend/auth.md`):
 * - `eip155`: `0x` + 40 lowercase hex
 * - `solana`: canonical base58 32-byte pubkey
 * - `sui`: `0x` + 64 lowercase hex (zero-padded)
 * - `near`: lowercase account id
 * - future/open families (`D-170`): trimmed non-empty string
 */
export function canonicalAccountAddress(family: string, input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`Empty address for family "${family}"`);
  }

  if (family === 'eip155') {
    const raw = parseEip55Address(trimmed);
    return `0x${Buffer.from(raw).toString('hex')}`;
  }
  if (family === 'solana') {
    const raw = parseSolanaAddress(trimmed);
    return formatSolanaAddress(raw);
  }
  if (family === 'sui') {
    const raw = parseSuiAddress(trimmed);
    return formatSuiAddress(raw);
  }
  if (family === 'near') {
    return trimmed.toLowerCase();
  }
  return trimmed;
}

/**
 * Formats a stored canonical address in the family's display form (`EIP-55` for `eip155`).
 */
export function formatAccountDisplay(family: string, stored: string): string {
  if (family === 'eip155') {
    return formatEip55Address(parseEip55Address(stored));
  }
  return stored;
}

/**
 * Formats raw protocol bytes (`anchor`, `destination`, `deposit_bytes`) into the family's
 * canonical display string for CAIP-10 / API projections.
 */
export function formatFamilyRawBytes(family: string, raw: Uint8Array): string {
  if (family === 'eip155' && raw.length === 20) {
    return formatEip55Address(raw);
  }
  if (family === 'solana' && raw.length === 32) {
    return formatSolanaAddress(raw);
  }
  if (family === 'sui' && raw.length === 32) {
    return formatSuiAddress(raw);
  }
  if (family === 'tvm' && raw.length === 32) {
    return `0:${Buffer.from(raw).toString('hex')}`;
  }
  if (family === 'near') {
    const asUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(raw);
    if (/^[a-z0-9._-]{2,64}$/.test(asUtf8)) {
      return asUtf8;
    }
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
