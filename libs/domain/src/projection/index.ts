import { formatEip55Address, parseEip55Address } from '@zkpay/family-evm';

export interface PayerTransferProjection {
  readonly network: string;
  readonly tx_hash: string;
  readonly source: string;
  readonly asset: string;
  readonly amount: string;
  readonly from: string | null;
  readonly status: string;
  readonly confirmations: number | null;
  readonly confirmations_required: number | null;
  readonly block_number: string;
  readonly block_time: string;
  readonly match: string;
}

export interface PayerSettlementProjection {
  readonly network: string;
  readonly tx_hash: string;
  readonly source?: string;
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
  readonly transfers: readonly PayerTransferProjection[];
  readonly settlements: readonly PayerSettlementProjection[];
  readonly exceptions: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly redirect_url: string | null;
  readonly order: string | null;
  readonly created_at: string;
  readonly sequence?: number;
}

/**
 * Formats a `Date` or ISO string as RFC 3339 UTC truncated to whole seconds (`Z` suffix, zero fractional ms)
 * per `05-backend/webhooks.md` "Formats that change bytes".
 */
export function formatUtcSeconds(input: Date | string): string {
  const d = input instanceof Date ? input : new Date(input);
  if (Number.isNaN(d.getTime())) {
    throw new RangeError(`Invalid timestamp: ${String(input)}`);
  }
  const iso = d.toISOString();
  return `${iso.slice(0, 19)}Z`;
}

/** Bytewise ASCII/UTF-8 string comparison (matches Postgres C collation and webhooks.md). */
export function compareUtf8Bytes(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Natural order comparator for `source` strings: compares contiguous ASCII digit runs numerically
 * so `log:2` sorts before `log:10` (`05-backend/webhooks.md`).
 */
export function naturalCompareSource(a: string, b: string): number {
  const partsA = a.match(/[0-9]+|[^0-9]+/g) ?? [];
  const partsB = b.match(/[0-9]+|[^0-9]+/g) ?? [];
  const len = Math.min(partsA.length, partsB.length);
  for (let i = 0; i < len; i += 1) {
    const pa = partsA[i] ?? '';
    const pb = partsB[i] ?? '';
    const isNumA = /^[0-9]+$/.test(pa);
    const isNumB = /^[0-9]+$/.test(pb);
    if (isNumA && isNumB) {
      const na = BigInt(pa);
      const nb = BigInt(pb);
      if (na !== nb) return na < nb ? -1 : 1;
      if (pa.length !== pb.length) return pa.length - pb.length;
    } else {
      const cmp = compareUtf8Bytes(pa, pb);
      if (cmp !== 0) return cmp;
    }
  }
  return partsA.length - partsB.length;
}

/** Normalizes any `eip155:<chain>:0x...` CAIP-10 or bare `0x...` EVM address to EIP-55 mixed case. */
export function normalizeEvmDisplayString(value: string): string {
  const caip10 = /^(eip155:[0-9]+:)(0x[0-9a-fA-F]{40})$/.exec(value);
  if (caip10?.[1] !== undefined && caip10[2] !== undefined) {
    return `${caip10[1]}${formatEip55Address(parseEip55Address(caip10[2]))}`;
  }
  const caip19 = /^(eip155:[0-9]+\/erc20:)(0x[0-9a-fA-F]{40})$/.exec(value);
  if (caip19?.[1] !== undefined && caip19[2] !== undefined) {
    return `${caip19[1]}${formatEip55Address(parseEip55Address(caip19[2]))}`;
  }
  if (/^0x[0-9a-fA-F]{40}$/.test(value)) {
    return formatEip55Address(parseEip55Address(value));
  }
  return value;
}

/**
 * Returns `[key, value]` metadata entries sorted strictly by UTF-8 bytes of the key
 * (`{"10":"x","2":"y","a":"w","b":"z"}`, never JS integer-key order, `05-backend/webhooks.md`).
 */
export function sortMetadataEntriesUtf8(
  metadata: Readonly<Record<string, string>>,
): Array<readonly [string, string]> {
  return Object.entries(metadata).sort(([ka], [kb]) => compareUtf8Bytes(ka, kb));
}

export function sortTransfersForProjection<
  T extends { readonly block_time: string; readonly network: string; readonly tx_hash: string; readonly source: string },
>(rows: readonly T[]): T[] {
  return rows.slice().sort((a, b) => {
    const ta = compareUtf8Bytes(a.block_time, b.block_time);
    if (ta !== 0) return ta;
    const na = compareUtf8Bytes(a.network, b.network);
    if (na !== 0) return na;
    const ha = compareUtf8Bytes(a.tx_hash, b.tx_hash);
    if (ha !== 0) return ha;
    return naturalCompareSource(a.source, b.source);
  });
}

export function sortSettlementsForProjection<
  T extends { readonly block_time: string; readonly network: string; readonly tx_hash: string; readonly source: string },
>(rows: readonly T[]): T[] {
  return sortTransfersForProjection(rows);
}

/** Formats a stored 10-char Crockford `ref` (`7W301Z651K`) into display `7W301-Z651K`. */
export function formatPaymentRefWithHyphen(rawRef: string): string {
  const clean = rawRef.replace(/-/g, '').toUpperCase();
  if (clean.length === 10) {
    return `${clean.slice(0, 5)}-${clean.slice(5, 10)}`;
  }
  return rawRef;
}

export interface ProjectionSourcePayment {
  readonly idText: string;
  readonly digestHex: string;
  readonly ref: string;
  readonly scheme: string;
  readonly network: string;
  readonly anchorCaip10: string;
  readonly destinationCaip10: string;
  readonly depositAddress: string;
  readonly asset: string;
  readonly amount: bigint | null;
  readonly quoteExpiry: Date | null;
  readonly kind: string;
  readonly livemode: boolean;
  readonly status: string;
  readonly amountStatus: string;
  readonly settlementStatus: string;
  readonly destinationRetiredAt: Date | null;
  readonly toleranceBps: number;
  readonly receivedConfirmed: bigint;
  readonly receivedPending: bigint;
  readonly exceptions: readonly string[];
  readonly metadata: Readonly<Record<string, string>>;
  readonly redirectUrl: string | null;
  readonly orderHandle: string | null;
  readonly createdAt: Date;
  readonly sequence?: number;
}

export interface ProjectionSourceTransfer {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly fromAddress: string | null;
  readonly status: string;
  readonly confirmations: number | null;
  readonly confirmationsRequired: number | null;
  readonly blockNumber: bigint;
  readonly blockTime: Date;
  readonly role: string;
  readonly match: string | null;
}

export interface ProjectionSourceSettlement {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly asset: string;
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly kind: string;
  readonly sweptBy: string | null;
  readonly blockTime: Date;
}

/**
 * Builds the canonical payer projection shared by `GET /v2/payments/{key}`, SSE, and webhook
 * event rows (`API-03`, `API-06`, `WH-01`). Never includes any owner-only field or `webhook_url`.
 */
export function serializePayerProjection(
  payment: ProjectionSourcePayment,
  transfers: readonly ProjectionSourceTransfer[],
  settlements: readonly ProjectionSourceSettlement[],
): PayerPaymentProjection {
  // Never expose `prefund` or `internal` transfers in the payer projection (`05-backend/README.md`)
  const visibleTransfers: PayerTransferProjection[] = sortTransfersForProjection(
    transfers
      .filter((t) => t.role === 'payment')
      .map((t) => ({
        network: t.network,
        tx_hash: t.network.startsWith('eip155:') ? t.txHash.toLowerCase() : t.txHash,
        source: t.source,
        asset: normalizeEvmDisplayString(t.asset),
        amount: t.amount.toString(10),
        from: t.fromAddress !== null ? normalizeEvmDisplayString(t.fromAddress) : null,
        status: t.status,
        confirmations: t.confirmations,
        confirmations_required: t.confirmationsRequired,
        block_number: t.blockNumber.toString(10),
        block_time: formatUtcSeconds(t.blockTime),
        match: t.match ?? 'unknown_asset',
      })),
  );

  const sortedSettlements = sortSettlementsForProjection(
    settlements.map((s) => ({
      network: s.network,
      tx_hash: s.network.startsWith('eip155:') ? s.txHash.toLowerCase() : s.txHash,
      source: s.source,
      asset: normalizeEvmDisplayString(s.asset),
      merchant_amount: s.merchantAmount.toString(10),
      fee_amount: s.feeAmount.toString(10),
      kind: s.kind,
      swept_by: s.sweptBy !== null ? normalizeEvmDisplayString(s.sweptBy) : null,
      block_time: formatUtcSeconds(s.blockTime),
    })),
  );

  // Build metadata object in bytewise sorted order for plain JSON consumers
  const sortedMetaEntries = sortMetadataEntriesUtf8(payment.metadata);
  const metadataObj: Record<string, string> = {};
  for (const [k, v] of sortedMetaEntries) {
    metadataObj[k] = v;
  }

  return {
    id: payment.idText.toLowerCase(),
    digest: payment.digestHex.toLowerCase(),
    ref: formatPaymentRefWithHyphen(payment.ref),
    scheme: payment.scheme,
    network: payment.network,
    anchor: normalizeEvmDisplayString(payment.anchorCaip10),
    destination: normalizeEvmDisplayString(payment.destinationCaip10),
    deposit_address: normalizeEvmDisplayString(payment.depositAddress),
    asset: normalizeEvmDisplayString(payment.asset),
    amount: payment.amount !== null ? payment.amount.toString(10) : null,
    quote_expiry: payment.quoteExpiry !== null ? formatUtcSeconds(payment.quoteExpiry) : null,
    kind: payment.kind,
    livemode: payment.livemode,
    status: payment.status,
    amount_status: payment.amountStatus,
    settlement_status: payment.settlementStatus,
    destination_retired_at:
      payment.destinationRetiredAt !== null
        ? formatUtcSeconds(payment.destinationRetiredAt)
        : null,
    tolerance_bps: payment.toleranceBps,
    received: {
      confirmed: payment.receivedConfirmed.toString(10),
      pending: payment.receivedPending.toString(10),
    },
    transfers: visibleTransfers,
    settlements: sortedSettlements.map(({ source: _source, ...rest }) => rest),
    exceptions: [...payment.exceptions],
    metadata: metadataObj,
    redirect_url: payment.redirectUrl,
    order: payment.orderHandle,
    created_at: formatUtcSeconds(payment.createdAt),
    ...(payment.sequence !== undefined ? { sequence: payment.sequence } : {}),
  };
}
