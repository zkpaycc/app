import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import { RECORDED_FULL_TABLE } from '../../../../../test/solana/yellowstone-messages.js';
import { CuckooFilter, hashKey, type HashedKey } from './cuckoo-filter.js';

const keyOf = (seed: number): HashedKey =>
  hashKey(createHash('sha256').update(String(seed)).digest());

function fill(filter: CuckooFilter, firstSeed = 0): number {
  let seed = firstSeed;
  while (filter.add(keyOf(seed))) seed += 1;
  return seed - firstSeed;
}

it('fills its table like the reference client, moving keys to make room', () => {
  const filter = new CuckooFilter(28);
  for (let seed = 0; seed < 28; seed += 1) filter.add(keyOf(seed));

  const { data, ...shape } = filter.toMessage();

  expect(Buffer.from(data).toString('hex')).toBe(Buffer.from(RECORDED_FULL_TABLE).toString('hex'));
  expect(shape).toEqual({
    bucketCount: 8,
    entriesPerBucket: 4,
    fingerprintBits: 16,
    hashSeed: 0x796c_6c77_7374_6e21n,
  });
});

it('holds the keys it was made for and rarely matches another', () => {
  const filter = new CuckooFilter(60_000);
  const added = fill(filter);

  let strangers = 0;
  for (let seed = 0; seed < added; seed += 1) expect(filter.has(keyOf(seed))).toBe(true);
  for (let seed = 1_000_000; seed < 1_100_000; seed += 1) strangers += Number(filter.has(keyOf(seed)));

  expect(added).toBeGreaterThanOrEqual(60_000);
  expect(strangers).toBeLessThan(30);
});

it('stays as it was when a key does not fit', () => {
  const filter = new CuckooFilter(28);
  const added = fill(filter);
  const before = filter.toMessage();

  expect(filter.add(keyOf(added))).toBe(false);

  expect(filter.toMessage()).toEqual(before);
});
