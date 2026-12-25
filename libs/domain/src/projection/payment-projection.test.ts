import { describe, expect, it } from 'vitest';
import {
  GOLDEN_ARRIVAL,
  GOLDEN_PAYMENT_ROW,
  goldenPayment,
} from '../../../../test/golden-payment.js';
import { projectPayment, type TransferRow } from './payment-projection.js';

describe('projectPayment', () => {
  const arrival = (change: Partial<TransferRow>): TransferRow => ({ ...GOLDEN_ARRIVAL, ...change });
  const at = (second: number): Date => new Date(Date.UTC(2026, 0, 1, 0, 0, second));

  it('writes addresses, assets and hashes the way they are shown', () => {
    expect(goldenPayment).toMatchObject({
      ref: '7W301-Z651K',
      scheme: 'eip155/1',
      anchor: 'eip155:8453:0xA1A1a1a1A1A1A1A1A1a1a1a1a1a1A1A1a1A1a1a1',
      asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
      created_at: '2025-12-31T10:00:00Z',
      transfers: [
        { tx_hash: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c' },
      ],
    });
  });

  it('lists arrivals from old to new, and those of one block in the order they happened', () => {
    const { transfers } = projectPayment(GOLDEN_PAYMENT_ROW, {
      arrivals: [
        arrival({ blockTime: at(2), source: 'log:0' }),
        arrival({ blockTime: at(1), source: 'log:10' }),
        arrival({ blockTime: at(1), source: 'log:2' }),
      ],
      sweeps: [],
    });

    expect(transfers.map(({ source }) => source)).toEqual(['log:2', 'log:10', 'log:0']);
  });

  it('shows what a sweep paid to the merchant and to zkpay', () => {
    const { settlements } = projectPayment(GOLDEN_PAYMENT_ROW, {
      arrivals: [],
      sweeps: [
        arrival({ direction: 'sweep', match: 'swept', amount: '995', feeAmount: '5', blockTime: at(3) }),
      ],
    });

    expect(settlements).toEqual([
      {
        network: 'eip155:8453',
        tx_hash: '0x5e1d3a76fbf824220eafc8c79ad578ad2b67d01b0c2425e2ac88d8e1ab5e6e2c',
        asset: 'eip155:8453/erc20:0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
        merchant_amount: '995',
        fee_amount: '5',
        kind: 'swept',
        swept_by: 'eip155:8453:0x2222222222222222222222222222222222222222',
        block_time: '2026-01-01T00:00:03Z',
      },
    ]);
  });

  it('says when the merchant stopped using the wallet', () => {
    const payment = projectPayment(
      { ...GOLDEN_PAYMENT_ROW, destinationRetiredAt: at(5) },
      { arrivals: [], sweeps: [] },
    );

    expect(payment.destination_retired_at).toBe('2026-01-01T00:00:05Z');
  });
});
