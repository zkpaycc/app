import { describe, expect, it } from 'vitest';
import {
  MAX_RFC3339_EPOCH_SECONDS,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
  naturalCompareSource,
} from './format.js';

describe('formatUtcSeconds', () => {
  it('cuts a time to whole seconds', () => {
    expect(formatUtcSeconds('2025-12-31T10:22:07.999Z')).toBe('2025-12-31T10:22:07Z');
  });

  it('writes the last second RFC 3339 allows, and refuses the next one', () => {
    const last = Number(MAX_RFC3339_EPOCH_SECONDS) * 1_000;

    expect(formatUtcSeconds(new Date(last))).toBe('9999-12-31T23:59:59Z');
    expect(() => formatUtcSeconds(new Date(last + 1_000))).toThrow(RangeError);
  });

  it.each([new Date(Number.NaN), 'soon'])('refuses %s', (time) => {
    expect(() => formatUtcSeconds(time)).toThrow(RangeError);
  });
});

describe('naturalCompareSource', () => {
  it('compares numbers by value and everything else by its letters', () => {
    const sorted = ['log:2', 'log:3', 'log:10', 'trace:0', 'trace:0.2', 'trace:0.10', 'trace:1'];

    expect(sorted.toReversed().sort(naturalCompareSource)).toEqual(sorted);
  });

  it('keeps numbers apart that differ only beyond 2^53', () => {
    expect(naturalCompareSource('log:9007199254740993', 'log:9007199254740992')).toBeGreaterThan(0);
  });
});

it('writes a payment ref with a hyphen in the middle', () => {
  expect(formatPaymentRefWithHyphen('7W301Z651K')).toBe('7W301-Z651K');
});
