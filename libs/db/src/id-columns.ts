import { digest as digestOf, encodeTerms, paymentRef, type DecodedId } from '@zkpay/core';
import type { PaymentEntity } from './entities/index.js';

type IdColumns = Pick<
  PaymentEntity,
  | 'digest'
  | 'idBytes'
  | 'scheme'
  | 'networkRef'
  | 'anchor'
  | 'destination'
  | 'nonce'
  | 'terms'
  | 'amount'
  | 'ref'
>;

/** Leaves out the family and the end of the quote, as an id can hold some that we cannot store. */
export function idColumnsOf({ fields, payload, terms }: DecodedId): IdColumns {
  const digest = Buffer.from(digestOf(payload));
  return {
    digest,
    idBytes: Buffer.from(payload),
    scheme: fields.scheme,
    networkRef: Buffer.from(fields.networkRef),
    anchor: Buffer.from(fields.anchor),
    destination: Buffer.from(fields.destination),
    nonce: Buffer.from(fields.nonce),
    terms: Buffer.from(encodeTerms(fields.terms)),
    amount: terms.amount?.toString(10) ?? null,
    ref: paymentRef(digest).replace('-', ''),
  };
}
