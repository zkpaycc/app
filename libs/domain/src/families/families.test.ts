import { describe, expect, it } from 'vitest';
import { getFamilySpec } from './index.js';

describe('the assets of a family', () => {
  it('reads an EVM token in the letter case the database holds', () => {
    expect(
      getFamilySpec('eip155')?.canonicalizeAssetFilter?.(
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
    const network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const token = {
      id: `${network}/token:${mint}`,
      network,
      standard,
      contract: mint,
      tokenProgram:
        standard === 'spl'
          ? 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
          : 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb',
      decimals: 6,
      symbol: 'USDC',
      sweepThreshold: '100000',
    };
    const assetTerm = Uint8Array.from([program, ...new Uint8Array(32).fill(0x11)]);

    expect(getFamilySpec('solana')?.matchesRegistryAsset?.(assetTerm, token)).toBe(expected);
  });
});
