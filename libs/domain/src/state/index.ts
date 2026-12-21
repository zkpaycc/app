import { INTERNAL_STATE_CHANGED_EVENT } from '../events/index.js';
import { canonicalTxHashForNetwork } from '../families/index.js';

export interface PaymentIdentity {
  readonly digestHex: string;
  readonly network: string;
  readonly kind: 'single' | 'reusable' | 'per_customer' | (string & {});
  readonly asset: string;
  readonly amount: bigint | null;
  readonly quoteExpiry: Date | null;
  readonly toleranceBps: number;
  readonly sweepThreshold: bigint;
}

export interface StateTransferRow {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly status: 'detected' | 'confirming' | 'confirmed' | 'dropped';
  readonly role: 'payment' | 'prefund' | 'internal';
  readonly match: 'expected' | 'wrong_asset' | 'wrong_network' | 'unknown_asset';
  readonly blockNumber: bigint;
  readonly blockTime: Date;
}

export interface StateSettlementRow {
  readonly network: string;
  readonly txHash: string;
  readonly source: string;
  readonly asset: string;
  readonly kind: 'swept' | 'deferred';
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly blockNumber: bigint;
}

export interface StoredPaymentState {
  readonly status: string;
  readonly amountStatus: string;
  readonly settlementStatus: string;
  readonly exceptions: readonly string[];
  readonly stateVersion: number;
}

export interface StateInput {
  readonly payment: PaymentIdentity;
  readonly transfers: readonly StateTransferRow[];
  readonly settlements: readonly StateSettlementRow[];
  readonly sweepsInFlight: number;
}

export interface StateEventSpec {
  readonly type: string;
  readonly dedupeKey: string;
  readonly triggerTransferKey?: string;
  readonly triggerSettlementKey?: string;
}

export interface StateOutput {
  readonly status: string;
  readonly amountStatus: string;
  readonly settlementStatus: string;
  readonly exceptions: readonly string[];
  readonly receivedConfirmed: bigint;
  readonly receivedPending: bigint;
  readonly changed: boolean;
  readonly nextStateVersion: number;
  readonly events: readonly StateEventSpec[];
}

export function formatFactKey(network: string, txHash: string, source: string): string {
  const normHash = canonicalTxHashForNetwork(network, txHash);
  return `${network}:${normHash}:${source}`;
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

const PAID_OR_ABOVE = new Set(['paid_within_tolerance', 'paid', 'overpaid', 'paid_late']);

/**
 * Pure payment state machine (`API-03`, `05-backend/README.md` "Payment state machine").
 * - Never reads wall-clock time; lateness is judged strictly by block time of the transfer crossing `L`.
 * - Only `role === 'payment'` and `status === 'confirmed'` transfers count toward paid outcomes (`D-98`).
 * - `destination_retired_at` is never an input (`D-147`).
 */
export function computeState(input: StateInput, previous: StoredPaymentState): StateOutput {
  const { payment, sweepsInFlight } = input;
  const digest = payment.digestHex.toLowerCase();
  const isSingle = payment.kind === 'single' && payment.amount !== null;

  // Filter strictly to payer transfers (ignore prefund & internal rows)
  const payerTransfers = input.transfers.filter((t) => t.role === 'payment');

  const expectedTransfers = payerTransfers.filter((t) => t.match === 'expected');
  const confirmedExpected = expectedTransfers
    .filter((t) => t.status === 'confirmed')
    .sort((a, b) => {
      if (a.blockNumber !== b.blockNumber) return a.blockNumber < b.blockNumber ? -1 : 1;
      const ta = a.blockTime.getTime() - b.blockTime.getTime();
      if (ta !== 0) return ta;
      return formatFactKey(a.network, a.txHash, a.source).localeCompare(
        formatFactKey(b.network, b.txHash, b.source),
      );
    });
  const pendingExpected = expectedTransfers.filter(
    (t) => t.status === 'detected' || t.status === 'confirming',
  );

  const confirmedWrongAsset = payerTransfers.filter(
    (t) => t.match === 'wrong_asset' && t.status === 'confirmed',
  );
  const confirmedWrongNetwork = payerTransfers.filter(
    (t) => t.match === 'wrong_network' && t.status === 'confirmed',
  );

  let receivedConfirmed = 0n;
  for (const t of confirmedExpected) {
    receivedConfirmed += t.amount;
  }

  let receivedPending = 0n;
  let hasConfirming = false;
  for (const t of pendingExpected) {
    receivedPending += t.amount;
    if (t.status === 'confirming') hasConfirming = true;
  }

  // ------------------------------------------------------------------
  // 1. Amount axis + exceptions
  // ------------------------------------------------------------------
  const exceptionsSet = new Set<string>();
  if (confirmedWrongAsset.length > 0) exceptionsSet.add('wrong_asset');
  if (confirmedWrongNetwork.length > 0) exceptionsSet.add('wrong_network');

  let amountStatus: string;
  let crossedLTransfer: StateTransferRow | undefined;
  let crossedATransfer: StateTransferRow | undefined;

  if (isSingle) {
    const A = payment.amount;
    const tBps = BigInt(payment.toleranceBps);
    const L = A - (A * tBps) / 10_000n;
    const M = payment.sweepThreshold;

    if (receivedConfirmed > 0n) {
      let running = 0n;
      for (const tx of confirmedExpected) {
        running += tx.amount;
        if (crossedLTransfer === undefined && running >= L) {
          crossedLTransfer = tx;
        }
        if (crossedATransfer === undefined && running > A) {
          crossedATransfer = tx;
        }
      }
    }

    if (receivedConfirmed === 0n) {
      if (receivedPending > 0n) {
        amountStatus = hasConfirming ? 'confirming' : 'seen';
      } else if (confirmedWrongAsset.length > 0) {
        amountStatus = 'wrong_asset';
      } else if (confirmedWrongNetwork.length > 0) {
        amountStatus = 'wrong_network';
      } else {
        amountStatus = 'waiting';
      }
    } else if (receivedConfirmed < L) {
      if (receivedConfirmed < M) {
        amountStatus = 'below_minimum';
        exceptionsSet.add('below_minimum');
      } else {
        amountStatus = 'partial';
      }
    } else {
      const isLate =
        payment.quoteExpiry !== null &&
        crossedLTransfer !== undefined &&
        crossedLTransfer.blockTime.getTime() > payment.quoteExpiry.getTime();
      const isOverpaid = receivedConfirmed > A;

      if (isLate) exceptionsSet.add('late');
      if (isOverpaid) exceptionsSet.add('overpaid');

      if (isLate) {
        amountStatus = 'paid_late';
      } else if (isOverpaid) {
        amountStatus = 'overpaid';
      } else if (receivedConfirmed < A) {
        amountStatus = 'paid_within_tolerance';
      } else {
        amountStatus = 'paid';
      }
    }
  } else {
    // Reusable or per_customer: never reaches `paid`; stops at `arrivals` once confirmed
    if (receivedConfirmed > 0n) {
      amountStatus = 'arrivals';
      if (receivedConfirmed < payment.sweepThreshold) {
        exceptionsSet.add('below_minimum');
      }
    } else if (receivedPending > 0n) {
      amountStatus = hasConfirming ? 'confirming' : 'seen';
    } else if (confirmedWrongAsset.length > 0) {
      amountStatus = 'wrong_asset';
    } else if (confirmedWrongNetwork.length > 0) {
      amountStatus = 'wrong_network';
    } else {
      amountStatus = 'waiting';
    }
  }

  // ------------------------------------------------------------------
  // 2. Settlement axis
  // ------------------------------------------------------------------
  const settlements = input.settlements;
  const maxSweptBlockByAsset = new Map<string, bigint>();
  let totalSweptExpected = 0n;

  for (const s of settlements) {
    if (s.kind === 'swept') {
      const prevBlock = maxSweptBlockByAsset.get(s.asset);
      if (prevBlock === undefined || s.blockNumber > prevBlock) {
        maxSweptBlockByAsset.set(s.asset, s.blockNumber);
      }
      if (s.network === payment.network && s.asset.toLowerCase() === payment.asset.toLowerCase()) {
        totalSweptExpected += s.merchantAmount + s.feeAmount;
      }
    }
  }

  let hasActiveDeferred = false;
  for (const s of settlements) {
    if (s.kind === 'deferred') {
      const laterSweepBlock = maxSweptBlockByAsset.get(s.asset);
      if (laterSweepBlock === undefined || laterSweepBlock <= s.blockNumber) {
        hasActiveDeferred = true;
        break;
      }
    }
  }

  let settlementStatus: string;
  if (hasActiveDeferred) {
    settlementStatus = 'held';
    exceptionsSet.add('held');
  } else if (receivedConfirmed > 0n && totalSweptExpected >= receivedConfirmed) {
    settlementStatus = 'forwarded';
  } else if (sweepsInFlight > 0) {
    settlementStatus = 'pending';
  } else {
    settlementStatus = 'none';
  }

  // ------------------------------------------------------------------
  // 3. One status word precedence: `held` beats `amount_status`
  // ------------------------------------------------------------------
  const status = settlementStatus === 'held' ? 'held' : amountStatus;
  const exceptions = [...exceptionsSet].sort();

  const stateDiffers =
    status !== previous.status ||
    amountStatus !== previous.amountStatus ||
    settlementStatus !== previous.settlementStatus ||
    !arraysEqual(exceptions, previous.exceptions);

  // ------------------------------------------------------------------
  // 4. Events + dedupe keys (safe on replay!)
  // ------------------------------------------------------------------
  const events: StateEventSpec[] = [];

  // payment.seen: once per payment when first expected transfer is detected/confirming/confirmed
  if (expectedTransfers.some((t) => t.status !== 'dropped')) {
    const firstSeen = expectedTransfers.find((t) => t.status !== 'dropped');
    if (firstSeen !== undefined) {
      events.push({
        type: 'payment.seen',
        dedupeKey: `payment.seen:${digest}`,
        triggerTransferKey: formatFactKey(firstSeen.network, firstSeen.txHash, firstSeen.source),
      });
    }
  }

  if (isSingle) {
    const A = payment.amount;
    const L = A - (A * BigInt(payment.toleranceBps)) / 10_000n;
    const M = payment.sweepThreshold;

    // Partial confirmations (each confirmed expected transfer while M <= running < L)
    let running = 0n;
    for (const tx of confirmedExpected) {
      running += tx.amount;
      if (running >= M && running < L) {
        const tkey = formatFactKey(tx.network, tx.txHash, tx.source);
        events.push({
          type: 'payment.partial',
          dedupeKey: `payment.partial:${digest}:${tkey}`,
          triggerTransferKey: tkey,
        });
      }
    }

    // Confirmed (paid / paid_within_tolerance / paid_late / overpaid)
    if (PAID_OR_ABOVE.has(amountStatus) && crossedLTransfer !== undefined) {
      events.push({
        type: 'payment.confirmed',
        dedupeKey: `payment.confirmed:${digest}`,
        triggerTransferKey: formatFactKey(
          crossedLTransfer.network,
          crossedLTransfer.txHash,
          crossedLTransfer.source,
        ),
      });
    }

    // Overpaid (including late + overpaid per D-173)
    if (exceptionsSet.has('overpaid') && crossedATransfer !== undefined) {
      const tkey = formatFactKey(
        crossedATransfer.network,
        crossedATransfer.txHash,
        crossedATransfer.source,
      );
      events.push({
        type: 'payment.overpaid',
        dedupeKey: `payment.overpaid:${digest}:${tkey}`,
        triggerTransferKey: tkey,
      });
    }
  } else {
    // Reusable / per_customer: one payment.confirmed per confirmed expected arrival (D-173)
    for (const tx of confirmedExpected) {
      const tkey = formatFactKey(tx.network, tx.txHash, tx.source);
      events.push({
        type: 'payment.confirmed',
        dedupeKey: `payment.confirmed:${digest}:${tkey}`,
        triggerTransferKey: tkey,
      });
    }
  }

  // Wrong asset & wrong network (one per confirmed transfer)
  for (const tx of confirmedWrongAsset) {
    const tkey = formatFactKey(tx.network, tx.txHash, tx.source);
    events.push({
      type: 'payment.wrong_asset',
      dedupeKey: `payment.wrong_asset:${digest}:${tkey}`,
      triggerTransferKey: tkey,
    });
  }
  for (const tx of confirmedWrongNetwork) {
    const tkey = formatFactKey(tx.network, tx.txHash, tx.source);
    events.push({
      type: 'payment.wrong_network',
      dedupeKey: `payment.wrong_network:${digest}:${tkey}`,
      triggerTransferKey: tkey,
    });
  }

  // Settlements: forwarded / deferred (one per settlement row)
  for (const s of settlements) {
    const skey = formatFactKey(s.network, s.txHash, s.source);
    if (s.kind === 'swept') {
      events.push({
        type: 'payment.forwarded',
        dedupeKey: `payment.forwarded:${digest}:${skey}`,
        triggerSettlementKey: skey,
      });
    } else {
      events.push({
        type: 'payment.deferred',
        dedupeKey: `payment.deferred:${digest}:${skey}`,
        triggerSettlementKey: skey,
      });
    }
  }

  const nextStateVersion = stateDiffers ? previous.stateVersion + 1 : previous.stateVersion;

  // Emit internal `payment.state_changed` for state transitions that have no webhook type of their own
  // (confirming, dropped->waiting, below_minimum, sweep pending/dropped), so SSE sees every transition.
  const amountChangedWithoutWebhook =
    amountStatus !== previous.amountStatus &&
    (amountStatus === 'confirming' ||
      amountStatus === 'waiting' ||
      amountStatus === 'below_minimum');
  const settlementChangedWithoutWebhook =
    settlementStatus !== previous.settlementStatus &&
    (settlementStatus === 'pending' || settlementStatus === 'none');

  if (stateDiffers && (amountChangedWithoutWebhook || settlementChangedWithoutWebhook)) {
    events.push({
      type: INTERNAL_STATE_CHANGED_EVENT,
      dedupeKey: `${INTERNAL_STATE_CHANGED_EVENT}:${digest}:${String(nextStateVersion)}`,
    });
  }

  return {
    status,
    amountStatus,
    settlementStatus,
    exceptions,
    receivedConfirmed,
    receivedPending,
    changed: stateDiffers,
    nextStateVersion,
    events,
  };
}
