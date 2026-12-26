import { describe, expect, it } from 'vitest';
import { canonicalizeJcs } from './accounts.js';

describe('canonicalizeJcs', () => {
  it('writes the example of RFC 8785 as the RFC does', () => {
    const example: unknown = JSON.parse(String.raw`{
      "numbers": [333333333.33333329, 1E30, 4.50, 2e-3, 0.000000000000000000000000001],
      "string": "\u20ac$\u000F\u000aA'\u0042\u0022\u005c\\\"\/",
      "literals": [null, true, false]
    }`);

    expect(canonicalizeJcs(example)).toBe(
      String.raw`{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\u000f\nA'B\"\\\\\"/"}`,
    );
  });

  it('sorts keys by their UTF-16 code units, at every depth', () => {
    const inOrder = ['\r', '1', '\u0080', '\u00f6', '\u20ac', '\ud83d\ude00', '\ufb33'];
    const reversed = Object.fromEntries(inOrder.toReversed().map((key) => [key, null]));
    const sorted = inOrder.map((key) => `${JSON.stringify(key)}:null`).join(',');

    expect(canonicalizeJcs([{ inner: reversed }])).toBe(`[{"inner":{${sorted}}}]`);
  });

  it('writes minus zero as zero', () => {
    expect(canonicalizeJcs(-0)).toBe('0');
  });

  it('leaves out a field without a value', () => {
    expect(canonicalizeJcs({ amount: undefined, asset: 'usdc' })).toBe('{"asset":"usdc"}');
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, 1n, undefined])(
    'refuses %s, which JSON cannot hold',
    (value) => {
      expect(() => canonicalizeJcs(value)).toThrow(RangeError);
    },
  );
});
