import { FAMILY_SPECS, getProtocolFallback } from './families/index.js';

export function canonicalAccountAddress(family: string, input: string): string {
  const trimmed = input.trim();
  if (trimmed.length === 0) {
    throw new RangeError(`Empty address for family "${family}"`);
  }

  const spec = FAMILY_SPECS.get(family);
  if (spec !== undefined) {
    return spec.canonicalAccountAddress(trimmed);
  }

  const fallback = getProtocolFallback(family);
  if (fallback?.canonicalAccountAddress !== undefined) {
    return fallback.canonicalAccountAddress(trimmed);
  }

  return trimmed;
}

export function formatAccountDisplay(family: string, stored: string): string {
  const spec = FAMILY_SPECS.get(family);
  if (spec !== undefined) {
    return spec.formatAccountDisplay(stored);
  }
  return stored;
}

export interface ParsedCaip10 {
  readonly family: string;
  readonly chain: string;
  readonly address: string;
}

export function splitCaip10(value: string): ParsedCaip10 | null {
  const match = /^([^:]+):([^:]+):(.+)$/.exec(value);
  if (match?.[1] === undefined || match[2] === undefined || match[3] === undefined) return null;
  return {
    family: match[1],
    chain: `${match[1]}:${match[2]}`,
    address: match[3],
  };
}

export function formatAccountCaip10Display(caip10: string): string {
  const parsed = splitCaip10(caip10);
  if (parsed === null) return caip10;
  return `${parsed.chain}:${formatAccountDisplay(parsed.family, parsed.address)}`;
}

export function formatFamilyRawBytes(family: string, raw: Uint8Array): string {
  const spec = FAMILY_SPECS.get(family);
  if (spec !== undefined) {
    return spec.formatRawBytes(raw);
  }

  const fallback = getProtocolFallback(family);
  if (fallback?.formatRawBytes !== undefined) {
    return fallback.formatRawBytes(raw);
  }

  return `0x${Buffer.from(raw).toString('hex')}`;
}

/** RFC 8785 sorts keys by their UTF-16 code units, as `<` does. */
export function canonicalizeJcs(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new RangeError('Non-finite numbers are not valid in JCS');
    }
    return JSON.stringify(value);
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
