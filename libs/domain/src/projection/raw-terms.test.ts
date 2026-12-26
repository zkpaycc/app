import { describe, expect, it } from 'vitest';
import { extractRawTermsBytes } from './raw-terms.js';

describe('extractRawTermsBytes', () => {
  const TERMS = [0x02, 0x01, 0x05, 0x80, 0x02, 0xaa, 0xbb];
  const NONCE = Array<number>(16).fill(0x33);
  const SHORT_FIELDS = [2, 0x21, 0x05, 1, 0x11, 1, 0x22];

  const termsOf = (...payload: number[]): number[] => [
    ...extractRawTermsBytes(Uint8Array.from(payload)),
  ];

  it('returns the terms as they were written, unknown ones included', () => {
    expect(termsOf(0x02, 0x01, 0x01, ...SHORT_FIELDS, ...NONCE, ...TERMS)).toEqual(TERMS);
  });

  it('returns nothing for a payment without terms', () => {
    expect(termsOf(0x02, 0x01, 0x01, ...SHORT_FIELDS, ...NONCE)).toEqual([]);
  });

  it('reads a family code and a field length that take two bytes', () => {
    const longDestination = [0xff, 0x01, 0x04, ...Array<number>(260).fill(0x44)];
    const payload = [0x02, 0xff, 0x01, 0x00, 0x01, 1, 0x01, 1, 0xaa, ...longDestination];

    expect(termsOf(...payload, ...NONCE, ...TERMS)).toEqual(TERMS);
  });

  it.each([
    ['before the family', [0x02]],
    ['inside a field', [0x02, 0x01, 0x01, 2, 0x21]],
    ['inside the nonce', [0x02, 0x01, 0x01, ...SHORT_FIELDS, 0x33]],
  ])('refuses a payload that ends %s', (_, payload) => {
    expect(() => termsOf(...payload)).toThrow(RangeError);
  });
});
