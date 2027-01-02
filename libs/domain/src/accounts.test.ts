import { describe, expect, it } from 'vitest';
import { formatAccountCaip10Display, splitCaip10 } from './accounts.js';

describe('CAIP-10 helpers', () => {
  it('splits TON raw addresses containing colons', () => {
    const hash = 'ab'.repeat(32);
    const caip10 = `tvm:-239:0:${hash}`;

    expect(splitCaip10(caip10)).toEqual({
      family: 'tvm',
      chain: 'tvm:-239',
      address: `0:${hash}`,
    });
    expect(formatAccountCaip10Display(caip10)).toBe(caip10);
  });

  it('formats EIP-155 CAIP-10 addresses with EIP-55 checksum casing', () => {
    const lower = 'eip155:84532:0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
    expect(formatAccountCaip10Display(lower)).toBe(
      'eip155:84532:0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
    );
  });
});
