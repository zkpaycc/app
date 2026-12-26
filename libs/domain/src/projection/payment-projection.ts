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
  readonly destinationRetiredAt: Date | null;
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

export interface ListedTransfers {
  readonly arrivals: readonly TransferRow[];
  readonly sweeps: readonly TransferRow[];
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
  /** The newest ones, oldest first. */
  readonly transfers: readonly PayerTransferProjection[];
  /** The newest ones, oldest first. */
  readonly settlements: readonly PayerSettlementProjection[];
  readonly exceptions: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly redirect_url: string | null;
  readonly created_at: string;
  /** Grows with every change, so of two copies the one with the higher number is newer. */
  readonly sequence: number;
}

/**
 * The API, live updates and webhooks all send this, so it never holds anything meant for the
 * merchant alone.
 */
export function projectPayment(
  payment: PaymentRow,
  { arrivals, sweeps }: ListedTransfers,
): PayerPaymentProjection {
  const { family, network } = payment;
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
    destination_retired_at: formatOptionalTime(payment.destinationRetiredAt),
    tolerance_bps: payment.toleranceBps,
    received: { confirmed: payment.receivedConfirmed, pending: payment.receivedPending },
    transfers: arrivals.toSorted(compareAge).map(projectTransfer),
    settlements: sweeps.toSorted(compareAge).map(projectSettlement),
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
    swept_by: formatOptionalAddress(network, sweep.fromAddress),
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

function formatOptionalAddress(network: string, address: string | null): string | null {
  return address === null ? null : formatDisplayIdentifierForNetwork(network, address);
}
