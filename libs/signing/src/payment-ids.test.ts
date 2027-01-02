import { decodeId, encodeId, type IdFields } from '@zkpay/core';
import { createRegistryClient, getSnapshot } from '@zkpay/registry';
import { mintId } from '@zkpay/sdk/mint';
import { schemeConstants } from '@zkpay/chains/evm';
import { beforeAll, describe, expect, it } from 'vitest';
import { readPaymentIds } from './payment-ids.js';

const DESTINATION = `0x${'11'.repeat(20)}`;

const registry = createRegistryClient(getSnapshot());

describe('readPaymentIds', () => {
  const { factoryBytes } = schemeConstants();
  let id: string;

  beforeAll(async () => {
    ({ id } = await mintId(
      { network: 'base-sepolia', asset: 'USDC' },
      { destination: DESTINATION },
    ));
  });

  const read = (...ids: string[]): unknown =>
    readPaymentIds(
      ids,
      { family: 'eip155', network: 'eip155:84532', anchor: factoryBytes },
      registry,
    );

  const changed = (change: Partial<IdFields>): string =>
    encodeId({ ...decodeId(id).fields, ...change });

  it('reads the payments that the contract serves', () => {
    const other = changed({ nonce: new Uint8Array(16).fill(1) });

    expect(read(id, other)).toEqual([decodeId(id), decodeId(other)]);
  });

  it('knows a network by the short reference that Sui ids hold', async () => {
    const payment = await mintId(
      { network: 'sui-testnet', asset: 'USDC' },
      { destination: `0x${'11'.repeat(32)}` },
    );
    const { anchor } = decodeId(payment.id).fields;
    const contract = { family: 'sui', network: 'sui:testnet', anchor };

    expect(readPaymentIds([payment.id], contract, registry)).toEqual([decodeId(payment.id)]);
  });

  it.each([
    ['is none', () => 'zkpay1nonsense', 'invalid_payment_id'],
    [
      'belongs to another family',
      () =>
        changed({
          family: 3,
          networkRef: new Uint8Array(32).fill(1),
          anchor: new Uint8Array(32).fill(1),
          destination: new Uint8Array(32).fill(1),
          terms: [],
        }),
      'payment_id_family_mismatch',
    ],
    ['is for another contract scheme', () => changed({ scheme: 2 }), 'payment_id_family_mismatch'],
    [
      'is on another network',
      () => changed({ networkRef: Uint8Array.of(1) }),
      'payment_id_network_mismatch',
    ],
    [
      'names another contract',
      () => changed({ anchor: new Uint8Array(20).fill(1) }),
      'payment_id_anchor_mismatch',
    ],
  ])('refuses an id that %s', (_, other, code) => {
    expect(() => read(id, other())).toThrow(expect.objectContaining({ code }));
  });
});
