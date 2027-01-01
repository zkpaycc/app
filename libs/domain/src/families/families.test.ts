import { describe, expect, it } from 'vitest';
import { FAMILY_SPECS, canonicalTxHashForNetwork } from './index.js';

describe('the assets of a family', () => {
  it('reads an EVM token in the letter case the database holds', () => {
    expect(
      FAMILY_SPECS.get('eip155')?.canonicalizeAssetFilter?.(
        'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      ),
    ).toBe('eip155:8453/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913');
  });

  it.each([
    ['spl', 0x00, true],
    ['spl', 0x01, false],
    ['token-2022', 0x00, false],
    ['token-2022', 0x01, true],
  ])('matches a Solana %s token to an id with program byte %i: %s', (standard, program, expected) => {
    const token = {
      standard,
      contract: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      tokenProgram:
        standard === 'spl'
          ? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
          : 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
    };
    const assetTerm = Uint8Array.from([program, ...new Uint8Array(32).fill(0x11)]);

    expect(FAMILY_SPECS.get('solana')?.matchesRegistryAsset?.(assetTerm, token)).toBe(expected);
  });
});

describe('the refusal of an EVM wallet', () => {
  const refusalFor = (code: string) => FAMILY_SPECS.get('eip155')?.formatDestinationRefusal?.(code);

  it.each([
    ['destination_rejects_native', 'refused a test payment'],
    ['destination_is_token', 'is a token contract'],
  ])('says for %s that the address %s', (code, reason) => {
    expect(refusalFor(code)).toEqual({ code, message: expect.stringContaining(reason) as string });
  });

  it('has no words of its own for a code that it does not know', () => {
    expect(refusalFor('destination_on_fire')).toBeUndefined();
  });
});

describe('the transaction hash of a network', () => {
  it.each([
    ['eip155:777777', '0xAbCd', '0xabcd'],
    ['solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1', '5VERv8NMvzbJMEkV', '5VERv8NMvzbJMEkV'],
    ['sui:testnet', '9mZ3Xk', '9mZ3Xk'],
  ])('on %s, %s is stored as %s', (network, written, stored) => {
    expect(canonicalTxHashForNetwork(network, written)).toBe(stored);
  });
});
