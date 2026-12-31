import type { StructuredLogger } from '@app/domain';
import type { BlockAdapter, BlockData, BlockHeader, BlockSettlement, BlockTransfer } from './adapter.js';
import type { PaymentLookup, WatchedPayment } from './watched-payments.js';

export interface CandidateTransfer {
  readonly txHash: string;
  readonly source: string;
  readonly payment: WatchedPayment;
  readonly from?: string;
  readonly asset: string;
  readonly amount: bigint;
  readonly method: string;
}

export interface SweepFact {
  readonly txHash: string;
  readonly source: string;
  readonly payment: WatchedPayment;
  readonly asset: string;
  readonly kind: 'swept' | 'deferred';
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo?: 'treasury' | 'destination';
  readonly sweptBy?: string;
}

export interface MatchedBlock {
  readonly header: BlockHeader;
  readonly candidates: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
}

export interface BlockProcessorOptions {
  readonly payments: PaymentLookup;
  readonly isCanonicalReceivingAccount?: BlockAdapter['isCanonicalReceivingAccount'] | undefined;
  readonly logger: StructuredLogger;
}

export class BlockProcessor {
  constructor(private readonly options: BlockProcessorOptions) {}

  async match(block: BlockData): Promise<MatchedBlock> {
    this.reportFeeCollections(block);
    const addresses = [
      ...block.transfers.map(({ to }) => to),
      ...block.settlements.map(({ address }) => address),
    ];
    const watched = await this.options.payments.byAddress(addresses);

    const candidates = block.transfers.flatMap((transfer) =>
      this.toCandidate(transfer, watched),
    );
    const sweepFacts = block.settlements.flatMap((settlement) =>
      toSweepFact(settlement, watched),
    );
    return { header: block.header, candidates, sweepFacts };
  }

  private reportFeeCollections({ feeCollections = [] }: BlockData): void {
    for (const { txHash, asset, amount, collectedBy } of feeCollections) {
      this.options.logger.warn('monitor_fees_collected', {
        tx_hash: txHash,
        asset,
        amount,
        collected_by: collectedBy,
      });
    }
  }

  private toCandidate(
    transfer: BlockTransfer,
    watched: ReadonlyMap<string, WatchedPayment>,
  ): CandidateTransfer[] {
    const payment = watched.get(transfer.to);
    if (payment === undefined) return [];
    const { isCanonicalReceivingAccount, logger } = this.options;
    if (isCanonicalReceivingAccount !== undefined && !isCanonicalReceivingAccount(transfer)) {
      logger.warn('monitor_other_token_account_paid', {
        deposit: transfer.to,
        mint: transfer.accountRef?.assetRef,
        account: transfer.accountRef?.account,
        tx_hash: transfer.txHash,
      });
      return [];
    }
    return [
      {
        txHash: transfer.txHash,
        source: transfer.source,
        payment,
        ...(transfer.from === undefined ? {} : { from: transfer.from }),
        asset: transfer.asset,
        amount: transfer.amount,
        method: transfer.method,
      },
    ];
  }
}

function toSweepFact(
  settlement: BlockSettlement,
  watched: ReadonlyMap<string, WatchedPayment>,
): SweepFact[] {
  const payment = watched.get(settlement.address);
  if (payment === undefined) return [];
  return [
    {
      txHash: settlement.txHash,
      source: settlement.source,
      payment,
      asset: settlement.asset,
      kind: settlement.kind === 'settled' ? 'swept' : 'deferred',
      merchantAmount: settlement.payoutAmount,
      feeAmount: settlement.feeAmount,
      ...(settlement.feeTo === undefined ? {} : { feeTo: settlement.feeTo }),
      ...(settlement.executor === undefined ? {} : { sweptBy: settlement.executor }),
    },
  ];
}
