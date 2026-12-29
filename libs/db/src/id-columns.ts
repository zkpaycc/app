import { canonicalWatchAddressForFamily } from '@app/domain';
import {
  digest as digestOf,
  encodeTerms,
  paymentRef,
  type AnyFamilyAdapter,
  type DecodedId,
  type Deposit,
} from '@zkpay/core';
import type { Asset, Network } from '@zkpay/registry';
import type { PaymentEntity } from './entities/index.js';

export interface ResolvedId {
  readonly id: DecodedId;
  readonly network: Network;
  readonly asset: Asset;
  readonly adapter: AnyFamilyAdapter;
  readonly deposit: Deposit;
}

/** Leaves out the family and the end of the quote, as an id can hold some that we cannot store. */
export function idColumnsOf({ fields, payload, terms }: DecodedId) {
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
  } satisfies Partial<PaymentEntity>;
}

/** The quote must end by `MAX_RFC3339_EPOCH_SECONDS`. */
export function paymentColumnsOf({ id, network, asset, adapter, deposit }: ResolvedId) {
  const { fields, terms } = id;
  const { caip2, family, testnet } = network;
  const destination = adapter.formatAddress(fields.destination, fields.networkRef);
  return {
    ...idColumnsOf(id),
    family,
    network: caip2,
    destinationCaip10: `${caip2}:${destination}`,
    asset: asset.id,
    quoteExpiry:
      terms.quoteExpiry === undefined ? null : new Date(Number(terms.quoteExpiry) * 1_000),
    depositBytes: Buffer.from(deposit.raw),
    depositAddress: deposit.address,
    watchAddress: canonicalWatchAddressForFamily(family, deposit.address),
    kind: terms.amount === undefined ? 'per_customer' : 'single',
    livemode: !testnet,
  } satisfies Partial<PaymentEntity>;
}
