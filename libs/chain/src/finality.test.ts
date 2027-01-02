import type { RegistryClient } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { finalityOf } from './finality.js';

describe('finalityOf', () => {
  it.each(['solidified', 'masterchain', 'final'] as const)(
    'treats %s as native finality with depth 0',
    (kind) => {
      const registry = {
        getNetwork: () => ({ finality: { kind, value: null, reorgWindow: 1, estimatedSeconds: 2 } }),
      } as unknown as RegistryClient;

      expect(finalityOf(registry, `test:${kind}`)).toEqual({ tag: kind, depth: 0n });
    },
  );
});
