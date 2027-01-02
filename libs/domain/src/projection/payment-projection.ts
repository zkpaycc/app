import { encodeId } from '@zkpay/core';
import { formatFamilyRawBytes } from '../accounts.js';
import {
  canonicalTxHashForNetwork,
  formatDisplayIdentifierForNetwork,
} from '../families/index.js';
import {
  compareUtf8Bytes,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
  naturalCompareSource,
  sortMetadataEntriesUtf8,
} from './format.js';

export interface PaymentRow {
  readonly digest: Uint8Array;
  readonly idBytes: Uint8Array;
  readonly ref: string;
  readonly family: string;
  readonly scheme: number;
  readonly network: string;
  readonly anchor: Uint8Array;
  readonly destinationCaip10: string;
  readonly depositAddress: string;
  readonly asset: string;
  readonly amount: string | null;
  readonly quoteExpiry: Date | null;
  readonly kind: string;
  readonly livemode: boolean;
  readonly status: string;
  readonly amountStatus: string;
  readonly settlementStatus: string;
  readonly toleranceBps: number;
  readonly receivedConfirmed: string;
  readonly receivedPending: string;
  readonly exceptions: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly redirectUrl: string | null;
  readonly createdAt: Date;
  readonly stateVersion: number;
}

export interface TransferRow {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly direction: 'in' | 'sweep';
  readonly asset: string;
  readonly amount: string;
  readonly feeAmount: string;
  readonly fromAddress: string | null;
  readonly status: string;
  readonly blockNumber: string;
  readonly blockTime: Date;
  readonly match: string;
}

export interface PayerTransferProjection {
  readonly network: string;
  readonly tx_hash: string;
  readonly source: string;
  readonly asset: string;
  readonly amount: string;
  readonly from: string | null;
  readonly status: string;
  readonly block_number: string;
  readonly block_time: string;
  readonly match: string;
}

export interface PayerSettlementProjection {
  readonly network: string;
  readonly tx_hash: string;
  readonly asset: string;
  readonly merchant_amount: string;
  readonly fee_amount: string;
  readonly kind: string;
  readonly swept_by: string | null;
  readonly block_time: string;
}

export interface PayerPaymentProjection {
  readonly id: string;
  readonly digest: string;
  readonly ref: string;
  readonly scheme: string;
  readonly network: string;
  readonly anchor: string;
  readonly destination: string;
  readonly deposit_address: string;
  readonly asset: string;
  readonly amount: string | null;
  readonly quote_expiry: string | null;
  readonly kind: string;
  readonly livemode: boolean;
  readonly status: string;
  readonly amount_status: string;
  readonly settlement_status: string;
  readonly destination_retired_at: string | null;
  readonly tolerance_bps: number;
  readonly received: {
    readonly confirmed: string;
    readonly pending: string;
  };
  /** Only the newest ones, oldest first. The same goes for `settlements`. */
  readonly transfers: readonly PayerTransferProjection[];
  readonly settlements: readonly PayerSettlementProjection[];
  readonly exceptions: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly redirect_url: string | null;
  readonly created_at: string;
  readonly sequence: number;
}

export interface CheckoutPaymentProjection extends PayerPaymentProjection {
  readonly checkout_url: string;
  readonly cancel_url: string | null;
  readonly return_on: 'detected' | 'confirmed';
  readonly auto_redirect_seconds: number;
}

export interface CheckoutPaymentFields {
  readonly cancelUrl: string | null;
  readonly returnOn: 'detected' | 'confirmed';
  readonly autoRedirectSeconds: number;
}

export function showCheckoutPayment(
  view: PayerPaymentProjection,
  payment: CheckoutPaymentFields,
  payOrigin: string,
): CheckoutPaymentProjection {
  return {
    ...view,
    checkout_url: `${payOrigin}/p/${view.id}`,
    cancel_url: payment.cancelUrl,
    return_on: payment.returnOn,
    auto_redirect_seconds: payment.autoRedirectSeconds,
  };
}

/** Everybody with the payment id sees this, so it never holds what only the merchant may know. */
export function projectPayment(
  payment: PaymentRow,
  transfers: readonly TransferRow[],
  destinationRetiredAt: Date | null = null,
): PayerPaymentProjection {
  const { family, network } = payment;
  const listed = transfers.toSorted(compareAge);
  const display = (identifier: string): string =>
    formatDisplayIdentifierForNetwork(network, identifier);
  return {
    id: encodeId(payment.idBytes),
    digest: Buffer.from(payment.digest).toString('hex'),
    ref: formatPaymentRefWithHyphen(payment.ref),
    scheme: `${family}/${String(payment.scheme)}`,
    network,
    anchor: display(`${network}:${formatFamilyRawBytes(family, payment.anchor)}`),
    destination: display(payment.destinationCaip10),
    deposit_address: display(payment.depositAddress),
    asset: display(payment.asset),
    amount: payment.amount,
    quote_expiry: formatOptionalTime(payment.quoteExpiry),
    kind: payment.kind,
    livemode: payment.livemode,
    status: payment.status,
    amount_status: payment.amountStatus,
    settlement_status: payment.settlementStatus,
    destination_retired_at: formatOptionalTime(destinationRetiredAt),
    tolerance_bps: payment.toleranceBps,
    received: { confirmed: payment.receivedConfirmed, pending: payment.receivedPending },
    transfers: listed.filter(({ direction }) => direction === 'in').map(projectTransfer),
    settlements: listed.filter(({ direction }) => direction === 'sweep').map(projectSettlement),
    exceptions: [...payment.exceptions],
    metadata: Object.fromEntries(sortMetadataEntriesUtf8(payment.metadata)),
    redirect_url: payment.redirectUrl,
    created_at: formatUtcSeconds(payment.createdAt),
    sequence: payment.stateVersion,
  };
}

export function projectTransfer(transfer: TransferRow): PayerTransferProjection {
  const { network } = transfer;
  return {
    network,
    tx_hash: canonicalTxHashForNetwork(network, transfer.txHash),
    source: transfer.source,
    asset: formatDisplayIdentifierForNetwork(network, transfer.asset),
    amount: transfer.amount,
    from: formatOptionalAddress(network, transfer.fromAddress),
    status: transfer.status,
    block_number: transfer.blockNumber,
    block_time: formatUtcSeconds(transfer.blockTime),
    match: transfer.match,
  };
}

export function projectSettlement(sweep: TransferRow): PayerSettlementProjection {
  const { network } = sweep;
  return {
    network,
    tx_hash: canonicalTxHashForNetwork(network, sweep.txHash),
    asset: formatDisplayIdentifierForNetwork(network, sweep.asset),
    merchant_amount: sweep.amount,
    fee_amount: sweep.feeAmount,
    kind: sweep.match,
    swept_by: formatOptionalCaip10(network, sweep.fromAddress),
    block_time: formatUtcSeconds(sweep.blockTime),
  };
}

function compareAge(a: TransferRow, b: TransferRow): number {
  return (
    a.blockTime.getTime() - b.blockTime.getTime() ||
    compareUtf8Bytes(a.network, b.network) ||
    compareUtf8Bytes(a.txHash, b.txHash) ||
    naturalCompareSource(a.source, b.source)
  );
}

function formatOptionalTime(time: Date | null): string | null {
  return time === null ? null : formatUtcSeconds(time);
}

function formatOptionalAddress(network: string, address: string | null | undefined): string | null {
  return address === null || address === undefined
    ? null
    : formatDisplayIdentifierForNetwork(network, address);
}

function formatOptionalCaip10(network: string, address: string | null | undefined): string | null {
  if (address === null || address === undefined) return null;
  const caip10 = address.startsWith(`${network}:`) ? address : `${network}:${address}`;
  return formatDisplayIdentifierForNetwork(network, caip10);
}
