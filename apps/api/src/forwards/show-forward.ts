import type { OwnerForward } from '@app/db';
import {
  formatDisplayIdentifierForNetwork,
  formatPaymentRefWithHyphen,
  formatUtcSeconds,
} from '@app/domain';
import { encodeId } from '@zkpay/core';
import type { Columns } from '../common/files.js';
import type { ForwardLedgerItemDto } from '../openapi/forwards.dto.js';

export const FORWARD_COLUMNS: Columns<ForwardLedgerItemDto> = {
  network: ({ network }) => network,
  tx_hash: ({ tx_hash: hash }) => hash,
  asset: ({ asset }) => asset,
  destination: ({ destination }) => destination,
  swept_by: ({ swept_by: address }) => address,
  block_time: ({ block_time: time }) => time,
  gross_amount: ({ gross_amount: amount }) => amount,
  fee_amount: ({ fee_amount: amount }) => amount,
  net_amount: ({ net_amount: amount }) => amount,
  payment_ids: ({ payments }) => payments.map(({ id }) => id).join(';'),
  payment_refs: ({ payments }) => payments.map(({ ref }) => ref).join(';'),
};

const sum = (amounts: readonly string[]): bigint =>
  amounts.reduce((total, amount) => total + BigInt(amount), 0n);

export function showForward({ payments, ...forward }: OwnerForward): ForwardLedgerItemDto {
  const [network = ''] = forward.asset.split('/');
  const net = sum(payments.map(({ netAmount }) => netAmount));
  const fee = sum(payments.map(({ feeAmount }) => feeAmount));
  const display = (value: string): string => formatDisplayIdentifierForNetwork(network, value);
  return {
    network,
    tx_hash: forward.txHash,
    asset: display(forward.asset),
    destination: display(forward.destination),
    swept_by: forward.sweptBy === null ? null : display(forward.sweptBy),
    block_time: formatUtcSeconds(forward.blockTime),
    gross_amount: (net + fee).toString(10),
    fee_amount: fee.toString(10),
    net_amount: net.toString(10),
    payments: payments.map((payment) => ({
      id: encodeId(payment.idBytes),
      digest: payment.digest.toString('hex'),
      ref: formatPaymentRefWithHyphen(payment.ref),
      reference_id: payment.referenceId,
      merchant_amount: payment.netAmount,
      fee_amount: payment.feeAmount,
    })),
  };
}
