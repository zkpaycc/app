import { decodePayload, encodePayload } from '@zkpay/core';
import { describe, expect, it } from 'vitest';
import { GOLDEN_PAYMENT_ROW } from '../../../test/golden-payment.js';
import { idColumnsOf } from './id-columns.js';

describe('idColumnsOf', () => {
  const golden = decodePayload(GOLDEN_PAYMENT_ROW.idBytes);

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
    const open = decodePayload(encodePayload({ ...golden.fields, terms: [] }));

    expect(idColumnsOf(open).amount).toBeNull();
  });
});
