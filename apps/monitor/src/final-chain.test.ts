import { describe, expect, it } from 'vitest';
import { highestSettled, listAncestry, proveFinal, topsOfRuns, type LinkedBlock, type StoredBlock } from './final-chain.js';

const block = (height: bigint, hash = `h${String(height)}`): StoredBlock => ({ height, hash });
const linked = (...heights: bigint[]): LinkedBlock[] =>
  heights.map((height) => ({ ...block(height), parentHash: `h${String(height - 1n)}` }));

/** A final chain where block 5 is `h5` and so on, which cannot tell about `unreadable`. */
function finalChain(unreadable: readonly bigint[] = []): {
  readonly asked: bigint[];
  readonly read: (height: bigint) => Promise<string>;
} {
  const asked: bigint[] = [];
  const read = (height: bigint): Promise<string> => {
    asked.push(height);
    return unreadable.includes(height)
      ? Promise.reject(new Error('unreadable'))
      : Promise.resolve(`h${String(height)}`);
  };
  return { asked, read };
}

describe('proveFinal', () => {
  it('proves linked blocks with one read', async () => {
    const { asked, read } = finalChain();
    const proof = await proveFinal(read, [block(2n), block(5n), block(3n)], linked(2n, 3n, 4n, 5n));
    expect(proof.final).toEqual([block(5n), block(3n), block(2n)]);
    expect(asked).toEqual([5n]);
  });

  it('reads again below a missing link', async () => {
    const { asked, read } = finalChain();
    const proof = await proveFinal(read, [block(5n), block(3n), block(2n)], linked(2n, 3n, 5n));
    expect(proof.final).toHaveLength(3);
    expect(asked).toEqual([5n, 3n]);
  });

  it('does not take a block for proven because one at its height is', async () => {
    const other = block(4n, 'other');
    const proof = await proveFinal(finalChain().read, [block(5n), other], linked(4n, 5n));
    expect(proof).toEqual({ final: [block(5n)], orphaned: [other], unknown: [] });
  });

  it('tells a height without a final block from those nobody can read, and why, lowest first', async () => {
    const read = (height: bigint): Promise<null> =>
      height === 5n
        ? Promise.resolve(null)
        : Promise.reject(new Error(`cannot read ${String(height)}`));
    const proof = await proveFinal(read, [block(6n), block(5n), block(4n)], []);
    expect(proof).toEqual({
      final: [],
      orphaned: [block(5n)],
      unknown: [
        { ...block(4n), reason: 'cannot read 4' },
        { ...block(6n), reason: 'cannot read 6' },
      ],
    });
  });

  it('takes every block of a source that only delivers final ones', async () => {
    const proof = await proveFinal(null, [block(5n), block(2n)], []);
    expect(proof.final).toHaveLength(2);
  });
});

describe('topsOfRuns', () => {
  it('names one block for each run of linked ones, highest first', () => {
    expect(topsOfRuns(linked(2n, 3n, 5n, 6n, 7n)).map(({ height }) => height)).toEqual([7n, 3n]);
  });
});

describe('listAncestry', () => {
  it('follows the parents down to the first one it does not know', () => {
    const stored = [...linked(1n, 3n, 4n, 5n), { ...block(4n, 'other'), parentHash: 'h3' }];
    expect(listAncestry(block(5n), stored).map(({ hash }) => hash)).toEqual(['h5', 'h4', 'h3']);
  });

  it('holds only the head when nothing else is known about it', () => {
    expect(listAncestry(block(5n), linked(3n, 4n))).toMatchObject([block(5n)]);
  });

  it('is empty without the hash of the head', () => {
    expect(listAncestry({ height: 5n, hash: null }, linked(4n, 5n))).toEqual([]);
  });

  it('ends at a parent that is not lower', () => {
    const stored = [
      { ...block(5n), parentHash: 'h4' },
      { ...block(4n), parentHash: 'h5' },
    ];
    expect(listAncestry(block(5n), stored)).toHaveLength(2);
  });
});

describe('highestSettled', () => {
  const settledBelow = async (
    unreadable: readonly bigint[],
    { own = [2n, 4n, 6n], lastFinal = 1n } = {},
  ): Promise<StoredBlock | undefined> =>
    highestSettled(
      await proveFinal(finalChain(unreadable).read, [block(2n), block(4n), block(6n)], []),
      linked(...own),
      lastFinal,
    );

  it('is the highest proven block', async () => {
    expect(await settledBelow([])).toEqual(block(6n));
    expect(await settledBelow([6n])).toEqual(block(4n));
  });

  it('stays below a block nobody can read', async () => {
    expect(await settledBelow([4n])).toEqual(block(2n));
    expect(await settledBelow([2n])).toBeUndefined();
  });

  it('is not held back by such a block at or below the last final one', async () => {
    expect(await settledBelow([2n], { lastFinal: 2n })).toEqual(block(6n));
  });

  it('never lies at or below the last final one', async () => {
    expect(await settledBelow([], { lastFinal: 6n })).toBeUndefined();
  });

  it('leads up to the position', async () => {
    expect(await settledBelow([], { own: [2n, 4n] })).toEqual(block(4n));
  });
});
