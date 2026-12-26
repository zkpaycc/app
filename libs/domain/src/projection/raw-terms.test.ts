import { describe, expect, it } from 'vitest';
import { extractRawTermsBytes } from './raw-terms.js';

describe('extractRawTermsBytes', () => {
  const addressOf = (byte: number): number[] => [20, ...Array<number>(20).fill(byte)];
  const ANCHOR = addressOf(0xa1);
  const DESTINATION = addressOf(0x11);
  const NONCE = Array<number>(16).fill(0x33);
  const PAYMENT = [0x02, 0x01, 0x01, 2, 0x21, 0x05, ...ANCHOR, ...DESTINATION, ...NONCE];
  const AMOUNT_AND_UNKNOWN_TERM = [0x02, 0x01, 0x05, 0x80, 0x02, 0xaa, 0xbb];

  it.each([
    ['the terms as they were written, unknown ones included', AMOUNT_AND_UNKNOWN_TERM],
    ['nothing for a payment without terms', []],
  ])('returns %s', (_, terms) => {
    expect([...extractRawTermsBytes(Uint8Array.of(...PAYMENT, ...terms))]).toEqual(terms);
  });
});
