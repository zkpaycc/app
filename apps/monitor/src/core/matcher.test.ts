import type { RegistryClient } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { watchedPayment } from '../../../../test/payment-lookup.js';
import { matchCandidateTransfer } from './matcher.js';

const registry = {
  getAsset: () => ({}),
} as unknown as RegistryClient;

describe('matchCandidateTransfer', () => {
  it('matches EVM ERC-20 assets case-insensitively', () => {
    const network = 'eip155:8453';
    const payment = watchedPayment(network, '0x1111111111111111111111111111111111111111', {
      asset: `${network}/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`,
    });

    expect(
      matchCandidateTransfer(
        {
          txHash: '0x01',
          source: 'log:0',
          amount: 100n,
          asset: `${network}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`,
          payment,
        },
        network,
        registry,
      ),
    ).toEqual({ match: 'expected', digest: payment.digest });
  });

  it('matches Solana mint assets case-sensitively', () => {
    const network = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
    const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
    const payment = watchedPayment(network, '11111111111111111111111111111112', {
      asset: `${network}/token:${mint}`,
    });

    expect(
      matchCandidateTransfer(
        {
          txHash: 'sig1',
          source: 'delta:1',
          amount: 100n,
          asset: `${network}/token:${mint.toLowerCase()}`,
          payment,
        },
        network,
        registry,
      ),
    ).toEqual({ match: 'wrong_asset', digest: payment.digest });
  });
});
