import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import { pageCursor, placeInTime } from './page-cursor.js';

describe('a page cursor', () => {
  const invoices = pageCursor('invoices', placeInTime(z.string()));
  const place = { time: '1766200001000000', key: '42' };

  it('names the place where the next page starts', () => {
    expect(z.decode(invoices, z.encode(invoices, place))).toEqual(place);
  });

  it('works only for the list that gave it out', () => {
    const receipts = pageCursor('receipts', placeInTime(z.string()));

    expect(z.safeDecode(receipts, z.encode(invoices, place)).success).toBe(false);
  });

  it('holds what orders the list, which can be a number alone', () => {
    const entries = pageCursor('entries', z.string().regex(/^\d+$/));

    expect(z.decode(entries, z.encode(entries, '42'))).toBe('42');
  });
});
