/**
 * Protocol-level display & byte-length fallbacks for non-launched protocol families defined in
 * `spec/id/families.csv` (`tron`, `tvm`, `near`). Keeps format-vector seeding (`API-02`) and
 * open-protocol decoding working without scattering family checks in generic code.
 */
interface ProtocolFallbackRules {
  readonly depositByteLength: number;
  canonicalAccountAddress?(trimmed: string): string;
  formatRawBytes?(raw: Uint8Array): string;
}

const PROTOCOL_FALLBACKS: Readonly<Record<string, ProtocolFallbackRules>> = {
  tron: {
    depositByteLength: 20,
  },
  tvm: {
    depositByteLength: 32,
    formatRawBytes(raw: Uint8Array): string {
      if (raw.length === 32) {
        return `0:${Buffer.from(raw).toString('hex')}`;
      }
      return `0x${Buffer.from(raw).toString('hex')}`;
    },
  },
  near: {
    depositByteLength: 20,
    canonicalAccountAddress(trimmed: string): string {
      return trimmed.toLowerCase();
    },
    formatRawBytes(raw: Uint8Array): string {
      const asUtf8 = new TextDecoder('utf-8', { fatal: false }).decode(raw);
      if (/^[a-z0-9._-]{2,64}$/.test(asUtf8)) {
        return asUtf8;
      }
      return `0x${Buffer.from(raw).toString('hex')}`;
    },
  },
};

export function getProtocolFallback(family: string): ProtocolFallbackRules | undefined {
  return PROTOCOL_FALLBACKS[family];
}
