import { createHash } from 'node:crypto';
import { base58 } from '@scure/base';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AccountFilter } from './account-filter.js';

const addressOf = (seed: number): string =>
  base58.encode(createHash('sha256').update(String(seed)).digest());

describe('AccountFilter', () => {
  let accounts: AccountFilter;

  beforeEach(() => {
    accounts = new AccountFilter(28);
  });

  it('has no table until an account is added', () => {
    expect(accounts.toMessages()).toEqual([]);
  });

  it('adds a table twice the size when the last one is full, and keeps every account', () => {
    for (let seed = 0; seed < 80; seed += 1) accounts.add(addressOf(seed));

    const tables = accounts.toMessages();
    const fingerprints = tables.flatMap(({ data }) => [
      ...new Uint16Array(data.buffer, data.byteOffset, data.byteLength / 2),
    ]);

    expect(tables.map(({ bucketCount }) => bucketCount)).toEqual([8, 16]);
    expect(fingerprints.filter((fingerprint) => fingerprint !== 0)).toHaveLength(80);
  });

  it('ignores an account it already matches', () => {
    accounts.add(addressOf(0));
    const before = accounts.toMessages();
    const changed = vi.fn();
    accounts.onChange(changed);

    accounts.add(addressOf(0));

    expect(changed).not.toHaveBeenCalled();
    expect(accounts.toMessages()).toEqual(before);
  });
});
