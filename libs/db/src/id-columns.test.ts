import { getFamilySdkAdapters } from '@app/domain';
import { createAdapterSet, decodePayload, encodePayload, type DecodedId } from '@zkpay/core';
import { NETWORKS, createRegistryClient, getSnapshot } from '@zkpay/registry';
import { describe, expect, it } from 'vitest';
import { GOLDEN_PAYMENT_ROW } from '../../../test/golden-payment.js';
import { idColumnsOf, paymentColumnsOf } from './id-columns.js';

const golden = decodePayload(GOLDEN_PAYMENT_ROW.idBytes);
const open = decodePayload(encodePayload({ ...golden.fields, terms: [] }));

describe('idColumnsOf', () => {
  it('reads the id of the documented example', () => {
    expect(idColumnsOf(golden)).toEqual({
      digest: GOLDEN_PAYMENT_ROW.digest,
      idBytes: Buffer.from(GOLDEN_PAYMENT_ROW.idBytes),
      scheme: 1,
      networkRef: Buffer.from('2105', 'hex'),
      anchor: Buffer.alloc(20, 0xa1),
      destination: Buffer.alloc(20, 0x11),
      nonce: Buffer.from('9f3a6c1e5b7d2048aa61c3f09e4d7b12', 'hex'),
      terms: Buffer.from(
        '0114833589fcd6edb6e08f4c7c32d4f71b54bda02913' + '020405f5e100' + '03046955b900',
        'hex',
      ),
      amount: '100000000',
      ref: '7W301Z651K',
    });
  });

  it('has no amount when the payer decides it', () => {
    expect(idColumnsOf(open).amount).toBeNull();
  });
});

describe('paymentColumnsOf', () => {
  const registry = createRegistryClient(getSnapshot());
  const deposit = {
    family: 'eip155',
    scheme: 1,
    address: `0x${'Cc'.repeat(20)}`,
    raw: Buffer.alloc(20, 0xcc),
    extras: {},
  };

  function columnsOf(id: DecodedId, networkId: string = NETWORKS.BASE) {
    const network = registry.getNetwork(networkId);
    const asset = registry.getAsset(GOLDEN_PAYMENT_ROW.asset);
    const adapter = createAdapterSet(getFamilySdkAdapters()).getByFamily('eip155');
    if (!network || !asset || !adapter) throw new Error('The registry changed');
    return paymentColumnsOf({ id, network, asset, adapter, deposit });
  }

  it('holds what the registry and the chain say about the documented example', () => {
    const { family, network, destinationCaip10, asset, quoteExpiry, kind, livemode } =
      GOLDEN_PAYMENT_ROW;

    expect(columnsOf(golden)).toEqual({
      ...idColumnsOf(golden),
      ...{ family, network, destinationCaip10, asset, quoteExpiry, kind, livemode },
      depositBytes: deposit.raw,
      depositAddress: deposit.address,
      watchAddress: deposit.address.toLowerCase(),
    });
  });

  it('can be paid again and again when the payer decides the amount', () => {
    expect(columnsOf(open)).toMatchObject({ kind: 'per_customer', amount: null, quoteExpiry: null });
  });

  it('is a test on a testnet', () => {
    expect(columnsOf(golden, NETWORKS.BASE_SEPOLIA).livemode).toBe(false);
  });
});
