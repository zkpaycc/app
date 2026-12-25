import { sumForwards, viewPayments, type PaymentEntity } from '@app/db';
import { formatUtcSeconds } from '@app/domain';
import type { Columns } from '../common/files.js';
import type { ExportedPaymentDto } from '../openapi/exports.dto.js';
import { showView } from '../payments/show.js';
import type { ApiRuntimeService } from '../runtime/api-runtime.service.js';

export const EXPORT_COLUMNS: Columns<ExportedPaymentDto> = {
  id: ({ id }) => id,
  ref: ({ ref }) => ref,
  network: ({ network }) => network,
  asset: ({ asset }) => asset,
  amount: ({ amount }) => amount,
  received_confirmed: ({ received }) => received.confirmed,
  status: ({ status }) => status,
  settlement_status: ({ settlement_status: status }) => status,
  livemode: ({ livemode }) => livemode,
  reference_id: ({ owner }) => owner?.reference_id ?? null,
  resolution: ({ owner }) => owner?.resolution ?? null,
  refund_tx_hash: ({ owner }) => owner?.refund_tx_hash ?? null,
  created_at: ({ created_at: time }) => time,
  digest: ({ digest }) => digest,
  kind: ({ kind }) => kind,
  asset_symbol: ({ asset_symbol: symbol }) => symbol,
  asset_decimals: ({ asset_decimals: decimals }) => decimals,
  payer_tx_hashes: ({ transfers }) =>
    listHashes(
      transfers.filter(({ match, status }) => match === 'expected' && status === 'confirmed'),
    ),
  forward_tx_hashes: ({ asset, settlements }) =>
    listHashes(settlements.filter((forward) => forward.kind === 'swept' && forward.asset === asset)),
  merchant_amount: ({ merchant_amount: amount }) => amount,
  fee_amount: ({ fee_amount: amount }) => amount,
  paid_at: ({ paid_at: time }) => time,
  forwarded_at: ({ forwarded_at: time }) => time,
};

export async function toExported(
  payments: readonly PaymentEntity[],
  runtime: ApiRuntimeService,
): Promise<ExportedPaymentDto[]> {
  const { manager } = runtime.dataSource;
  const [viewed, forwards] = await Promise.all([
    viewPayments(manager, payments),
    sumForwards(manager, payments),
  ]);
  return viewed.map((shown) => {
    const { payment, view } = shown;
    const asset = runtime.registry.client.getAsset(payment.asset);
    const forwarded = forwards.get(view.digest);
    return {
      ...showView(shown, { isOwner: true }, runtime),
      asset_symbol: asset?.symbol ?? null,
      asset_decimals: asset?.decimals ?? null,
      merchant_amount: forwarded?.netAmount ?? '0',
      fee_amount: forwarded?.feeAmount ?? '0',
      paid_at: payment.paidAt === null ? null : formatUtcSeconds(payment.paidAt),
      forwarded_at: forwarded === undefined ? null : formatUtcSeconds(forwarded.lastAt),
    };
  });
}

const listHashes = (moves: readonly { readonly tx_hash: string }[]): string =>
  [...new Set(moves.map(({ tx_hash: hash }) => hash))].join(';');
