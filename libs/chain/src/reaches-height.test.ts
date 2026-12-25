import { describe, expect, it } from 'vitest';
import { providerAt } from '../../../test/provider-at.js';
import { RpcProviderPool } from './provider-pool.js';
import { reachesHeight } from './reaches-height.js';

const HEIGHT = 1_000n;

describe('reachesHeight', () => {
  /** What a pool answers whose providers have these heights, in the order of the configuration. */
  function readHeight(heights: Readonly<Record<string, bigint>>): Promise<bigint> {
    const pool = new RpcProviderPool({
      network: 'eip155:8453',
      providers: Object.keys(heights).map((name) => providerAt('http://127.0.0.1:1', { name })),
    });
    return pool.read('height', { methodClass: 'head', ...reachesHeight(HEIGHT) }, ({ name }) =>
      Promise.resolve(heights[name] ?? 0n),
    );
  }

  it('takes the first provider that is there', async () => {
    expect(await readHeight({ first: HEIGHT, second: HEIGHT + 5n })).toBe(HEIGHT);
  });

  it('asks the next provider when one is behind', async () => {
    expect(await readHeight({ stuck: 500n, second: HEIGHT })).toBe(HEIGHT);
  });

  it('takes the highest when none is there yet', async () => {
    expect(await readHeight({ stuck: 500n, second: 999n, third: 998n })).toBe(999n);
  });
});
