import { RegistryProvider } from '@app/chain';
import { describe, expect, it } from 'vitest';
import type { CandidateTransfer } from './families/adapter.js';
import { matchCandidateTransfer } from './matcher.js';

const BASE = 'eip155:8453';
const ETHEREUM = 'eip155:1';
const USDC = `${BASE}/erc20:0x833589fcd6edb6e08f4c7c32d4f71b54bda02913`;
const NATIVE = `${BASE}/slip44:60`;

describe('matchCandidateTransfer', () => {
  const registry = new RegistryProvider({ nodeEnv: 'test' }).client;
  const digest = Buffer.alloc(32, 1);
  const payment = { digest, network: BASE, asset: USDC, address: '0x', addressBytes: Buffer.alloc(20) };
  const transfer = (change: Partial<CandidateTransfer> = {}): CandidateTransfer => ({
    txHash: '0x1',
    source: 'log:0',
    payment,
    asset: USDC,
    amount: 1n,
    internal: false,
    method: 'log',
    ...change,
  });

  it.each([
    ['the asset asked for', transfer(), { role: 'payment', match: 'expected', digest }],
    [
      'the same asset in other letter case',
      transfer({ payment: { ...payment, asset: USDC.toUpperCase() } }),
      { role: 'payment', match: 'expected', digest },
    ],
    [
      'another known asset',
      transfer({ asset: NATIVE }),
      { role: 'payment', match: 'wrong_asset', digest },
    ],
    [
      'an unknown asset',
      transfer({ asset: `${BASE}/erc20:0x${'de'.repeat(20)}` }),
      { role: 'payment', match: 'unknown_asset', digest: null },
    ],
    [
      'a payment asked for on another network',
      transfer({ payment: { ...payment, network: ETHEREUM } }),
      { role: 'payment', match: 'wrong_network', digest },
    ],
    [
      'an unknown asset, although the network is wrong too',
      transfer({ asset: 'fake', payment: { ...payment, network: ETHEREUM } }),
      { role: 'payment', match: 'unknown_asset', digest: null },
    ],
    [
      'money that a sweep moved',
      transfer({ internal: true }),
      { role: 'internal', match: null, digest },
    ],
  ])('recognizes %s', (_, candidate, decision) => {
    expect(matchCandidateTransfer(candidate, BASE, registry)).toEqual(decision);
  });
});
