import { projectPayment, type PaymentRow, type TransferRow } from '@app/domain';
import { decodeId } from '@zkpay/core';

const NETWORK = 'eip155:8453';
const USDC = `${NETWORK}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
const ID =
  'zkpay1qgqszq3pq522rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs3gyg3zyg3zyg3zyg3zyg3zyg3zyg3zyg3r8e6ds09klfqfz4xrslsnexhkyspzjpntz0u6mkmdcy0f37r948hrd2tmgpfzvpqgp04uyqqxprf2kusquua06c';

/** The payment of the documented webhook example, as the database holds it. */
export const GOLDEN_PAYMENT_ROW: PaymentRow = {
  digest: Buffer.from('3f0600fcc50ceefd8f341971433bba95c028b157c678c103e8af2fc4e8466437', 'hex'),
  idBytes: decodeId(ID).payload,
  ref: '7W301Z651K',
  family: 'eip155',
  scheme: 1,
  network: NETWORK,
  anchor: Buffer.alloc(20, 0xa1),
  destinationCaip10: `${NETWORK}:0x1111111111111111111111111111111111111111`,
  depositAddress: '0x3333333333333333333333333333333333333333',
  asset: USDC,
  amount: '100000000',
  quoteExpiry: new Date('2026-01-01T00:00:00Z'),
  kind: 'single',
  livemode: true,
  status: 'paid',
  amountStatus: 'paid',
  settlementStatus: 'none',
  destinationRetiredAt: null,
  toleranceBps: 100,
  receivedConfirmed: '100000000',
  receivedPending: '0',
  exceptions: [],
  metadata: { cart: '4411' },
  redirectUrl: 'https://shop.example/thanks/4411',
  createdAt: new Date('2025-12-31T10:00:00.987Z'),
  stateVersion: 3,
};

export const GOLDEN_ARRIVAL: TransferRow = {
  network: NETWORK,
  txHash: '0x5E1D3A76FBF824220EAFC8C79AD578AD2B67D01B0C2425E2AC88D8E1AB5E6E2C',
  source: 'log:12',
  direction: 'in',
  asset: USDC,
  amount: '100000000',
  feeAmount: '0',
  fromAddress: `${NETWORK}:0x2222222222222222222222222222222222222222`,
  status: 'confirmed',
  blockNumber: '40211455',
  blockTime: new Date('2025-12-31T10:22:07.456Z'),
  match: 'expected',
};

export const goldenPayment = projectPayment(GOLDEN_PAYMENT_ROW, {
  arrivals: [GOLDEN_ARRIVAL],
  sweeps: [],
});
