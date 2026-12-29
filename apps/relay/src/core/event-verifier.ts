import type { GetTransactionResult, Transaction, TransactionReader } from '@app/chain';
import {
  getFamilySpecForNetwork,
  splitProtocolFee,
  type PaymentEventData,
  type PayerSettlementProjection,
  type PayerTransferProjection,
} from '@app/domain';
import { LRUCache } from 'lru-cache';
import type { SentEvent } from './delivery-store.js';
import { DEFAULT_VERIFY_TIMEOUT_MS } from './retry-policy.js';

const CACHE_TTL_MS = 60_000;
const CACHE_MAX_ENTRIES = 10_000;
/** Grace window before a freshly-settled tx missing from a lagging RPC node is treated as invalid. */
const SETTLEMENT_LAG_GRACE_MS = 30_000;

export type EventVerificationResult =
  | { readonly status: 'verified' }
  | { readonly status: 'invalid'; readonly reason: string }
  | { readonly status: 'unavailable'; readonly reason: string };

export interface EventVerifierOptions {
  readonly transactionReader: TransactionReader;
  readonly timeoutMs?: number;
}

/**
 * Chain-agnostic business verifier for outgoing webhook events.
 *
 * Queries on-chain truth purely through `@app/chain`'s generic `TransactionReader.getTransaction()`
 * and checks that payment transfer/settlement facts match on-chain state before delivery.
 */
export class EventVerifier {
  private readonly timeoutMs: number;
  private readonly finalizedCache = new LRUCache<string, Transaction>({
    max: CACHE_MAX_ENTRIES,
    ttl: CACHE_TTL_MS,
  });

  constructor(private readonly options: EventVerifierOptions) {
    this.timeoutMs = options.timeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
  }

  async verify(event: SentEvent, signal?: AbortSignal): Promise<EventVerificationResult> {
    if (!isPaymentEventData(event.data)) {
      return { status: 'verified' };
    }
    const { payment, transfer, settlement } = event.data;
    if (transfer !== undefined) {
      return this.verifyTransfer(payment, transfer, signal);
    }
    if (settlement !== undefined) {
      return this.verifySettlement(payment, settlement, signal);
    }
    return { status: 'verified' };
  }

  private async verifyTransfer(
    payment: PaymentEventData['payment'],
    transfer: PayerTransferProjection,
    signal?: AbortSignal,
  ): Promise<EventVerificationResult> {
    if (transfer.status === 'dropped') {
      const result = await this.lookup(transfer.network, transfer.tx_hash, true, signal);
      if (result.status === 'unavailable') return result;
      if (
        result.status === 'found' &&
        result.transaction.finalized &&
        result.transaction.status === 'succeeded'
      ) {
        return { status: 'invalid', reason: 'tx_confirmed_on_chain' };
      }
      return { status: 'verified' };
    }
    const requireFinalized = transfer.status === 'confirmed';
    const expectedBlock = parseOptionalBigInt(transfer.block_number);
    const result = await this.lookup(transfer.network, transfer.tx_hash, requireFinalized, signal);

    if (result.status === 'unavailable') return result;
    if (result.status === 'not_found') {
      if (expectedBlock !== null && result.headBlock < expectedBlock) {
        return { status: 'unavailable', reason: 'rpc_behind' };
      }
      return { status: 'invalid', reason: 'tx_not_found' };
    }

    const { transaction } = result;
    if (transaction.status !== 'succeeded') {
      return { status: 'invalid', reason: 'tx_failed' };
    }
    if (requireFinalized && !transaction.finalized) {
      return { status: 'unavailable', reason: 'not_yet_finalized' };
    }

    const expectedAmount = BigInt(transfer.amount);
    if (!matchesTransferFacts(transaction, payment, transfer, expectedAmount)) {
      return { status: 'invalid', reason: 'transfer_mismatch' };
    }
    return { status: 'verified' };
  }

  private async verifySettlement(
    payment: PaymentEventData['payment'],
    settlement: PayerSettlementProjection,
    signal?: AbortSignal,
  ): Promise<EventVerificationResult> {
    const result = await this.lookup(settlement.network, settlement.tx_hash, true, signal);

    if (result.status === 'unavailable') return result;
    if (result.status === 'not_found') {
      const settledAtMs = Date.parse(settlement.block_time);
      if (Number.isFinite(settledAtMs) && Date.now() - settledAtMs < SETTLEMENT_LAG_GRACE_MS) {
        return { status: 'unavailable', reason: 'rpc_behind' };
      }
      return { status: 'invalid', reason: 'tx_not_found' };
    }

    const { transaction } = result;
    if (!transaction.finalized) {
      return { status: 'unavailable', reason: 'not_yet_finalized' };
    }
    if (settlement.kind === 'deferred') {
      return { status: 'verified' };
    }
    if (transaction.status !== 'succeeded') {
      return { status: 'invalid', reason: 'tx_failed' };
    }

    const merchantAmount = BigInt(settlement.merchant_amount);
    if (merchantAmount > 0n) {
      const sameAssetTransfers = transaction.transfers.filter((entry) =>
        sameIdentifier(settlement.network, entry.asset, settlement.asset),
      );
      if (sameAssetTransfers.length > 0) {
        const destination = addressOfCaip10(payment.destination);
        const receivedByDestination = sameAssetTransfers
          .filter((entry) => sameIdentifier(settlement.network, entry.to, destination))
          .reduce((sum, entry) => sum + entry.amount, 0n);
        if (receivedByDestination < merchantAmount) {
          const anchor = addressOfCaip10(payment.anchor);
          const onlyAnchorValueTx = sameAssetTransfers.every(
            (entry) =>
              entry.source === 'tx' && sameIdentifier(settlement.network, entry.to, anchor),
          );
          const fundedAnchor = onlyAnchorValueTx
            ? sameAssetTransfers.reduce((sum, entry) => sum + entry.amount, 0n)
            : 0n;
          if (fundedAnchor < merchantAmount + BigInt(settlement.fee_amount)) {
            return { status: 'invalid', reason: 'settlement_mismatch' };
          }
        }
      }
    }

    return { status: 'verified' };
  }

  private async lookup(
    network: string,
    txHash: string,
    useFinalizedCache: boolean,
    signal?: AbortSignal,
  ): Promise<GetTransactionResult> {
    const cacheKey = `${network}:${txHash.toLowerCase()}`;
    if (useFinalizedCache) {
      const hit = this.finalizedCache.get(cacheKey);
      if (hit !== undefined) return { status: 'found', transaction: hit };
    }

    const timeout = AbortSignal.timeout(this.timeoutMs);
    const combined = signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
    try {
      const result = await this.options.transactionReader.getTransaction(network, txHash, combined);
      if (result.status === 'found' && result.transaction.finalized) {
        this.finalizedCache.set(cacheKey, result.transaction);
      }
      return result;
    } catch (error) {
      if (signal?.aborted) return { status: 'unavailable', reason: 'aborted' };
      if (timeout.aborted) return { status: 'unavailable', reason: 'verify_timeout' };
      return {
        status: 'unavailable',
        reason: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

function isPaymentEventData(data: unknown): data is PaymentEventData {
  return typeof data === 'object' && data !== null && 'payment' in data;
}

function matchesTransferFacts(
  transaction: Transaction,
  payment: PaymentEventData['payment'],
  transfer: PayerTransferProjection,
  expectedAmount: bigint,
): boolean {
  // Internal contract calls (e.g. trace:0 on pre-Amsterdam EVM) are verified via receipt
  // execution status & finality without requiring trace-capable RPCs on every relay node.
  if (transfer.source.startsWith('trace:')) return true;

  if (
    sumTransfersTo(transaction, transfer.network, transfer.asset, payment.deposit_address) >=
    expectedAmount
  ) {
    return true;
  }

  // Atomic same-tx direct-settle forwards funds straight out without leaving a net credit on
  // deposit_address. On detection (`payment.seen`), `payment.settlements` is still empty because
  // settlement is only confirmed at finality, so also accept pending direct-settle events when
  // the chain credits either the destination with at least the merchant payout or the anchor
  // contract with the full native payment value.
  const confirmedSettlement = payment.settlements.find((settlement) =>
    sameIdentifier(transfer.network, settlement.tx_hash, transfer.tx_hash),
  );
  const isPendingDirectSettle =
    transfer.status === 'detected' && payment.settlement_status === 'pending';
  if (confirmedSettlement !== undefined || isPendingDirectSettle) {
    const { merchant: protocolMinMerchant } = splitProtocolFee(expectedAmount);
    const confirmedMerchant =
      confirmedSettlement === undefined ? 0n : BigInt(confirmedSettlement.merchant_amount);
    const requiredMerchant =
      confirmedMerchant > protocolMinMerchant ? confirmedMerchant : protocolMinMerchant;
    if (requiredMerchant > 0n) {
      const destination = addressOfCaip10(payment.destination);
      if (
        sumTransfersTo(transaction, transfer.network, transfer.asset, destination) >=
        requiredMerchant
      ) {
        return true;
      }
    }
    const anchor = addressOfCaip10(payment.anchor);
    if (
      sumTransfersTo(transaction, transfer.network, transfer.asset, anchor, 'tx') >= expectedAmount
    ) {
      return true;
    }
  }

  return false;
}

function sumTransfersTo(
  transaction: Transaction,
  network: string,
  asset: string,
  recipient: string,
  source?: string,
): bigint {
  return transaction.transfers
    .filter(
      (entry) =>
        (source === undefined || entry.source === source) &&
        sameIdentifier(network, entry.asset, asset) &&
        sameIdentifier(network, entry.to, recipient),
    )
    .reduce((sum, entry) => sum + entry.amount, 0n);
}

function sameIdentifier(network: string, a: string, b: string): boolean {
  const caseInsensitive = getFamilySpecForNetwork(network)?.addressCaseInsensitive ?? false;
  return caseInsensitive ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function addressOfCaip10(caip10: string): string {
  const firstColon = caip10.indexOf(':');
  if (firstColon === -1) return caip10;
  const secondColon = caip10.indexOf(':', firstColon + 1);
  return secondColon === -1 ? caip10 : caip10.slice(secondColon + 1);
}

function parseOptionalBigInt(value: string): bigint | null {
  try {
    return BigInt(value);
  } catch {
    return null;
  }
}
