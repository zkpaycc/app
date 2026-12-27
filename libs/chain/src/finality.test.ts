import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { finalityOf } from './finality.js';

const NETWORK = 'eip155:1';

describe('finalityOf', () => {
  function finalityUnder(policy: { kind: string; value: string | number | null }) {
    const snapshot = getSnapshot();
    const networks = snapshot.networks.map((network) => ({
      ...network,
      finality: { ...policy, reorgWindow: 64 },
    }));
    return finalityOf(createRegistryClient({ ...snapshot, networks }), NETWORK);
  }

  it('takes the block the nodes call final', () => {
    expect(finalityUnder({ kind: 'tag', value: 'safe' })).toEqual({ tag: 'safe', depth: 0n });
  });

  it('counts a depth from the newest block', () => {
    expect(finalityUnder({ kind: 'depth', value: 15 })).toEqual({ tag: 'latest', depth: 15n });
  });

  it('supports commitment and checkpoint finality kinds', () => {
    expect(finalityUnder({ kind: 'commitment', value: 'finalized' })).toEqual({
      tag: 'finalized',
      depth: 0n,
    });
    expect(finalityUnder({ kind: 'checkpoint', value: null })).toEqual({
      tag: 'checkpoint',
      depth: 0n,
    });
  });

  it('prefers an explicit confirmations override over the registry tag', () => {
    const registry = createRegistryClient(getSnapshot());
    expect(finalityOf(registry, NETWORK, 6)).toEqual({ tag: 'latest', depth: 6n });
  });

  it.each([
    { kind: 'unknown', value: null },
    { kind: 'tag', value: 1 },
    { kind: 'depth', value: 'safe' },
  ])('throws under %o', (policy) => {
    expect(() => finalityUnder(policy)).toThrow('No finality policy is known for eip155:1');
  });

  it('throws for a network it does not know', () => {
    expect(() => finalityOf(createRegistryClient(getSnapshot()), 'eip155:0')).toThrow(
      'No finality policy is known for eip155:0',
    );
  });
});
