import type { CandidateTransfer, MatchedMoves, SweepFact } from './block-processor.js';

/** Everything that we store of a transfer and that the chain decides, so without its match. */
export interface Move {
  readonly txHash: string;
  readonly kind: 'arrival' | 'swept' | 'deferred';
  readonly source: string;
  /** In hex. */
  readonly deposit: string;
  readonly from: string | null;
  readonly asset: string;
  readonly amount: string;
  readonly fee: string;
}

export function listMoves({ candidates, sweepFacts }: MatchedMoves): Move[] {
  return [...candidates.map(toArrivalMove), ...sweepFacts.map(toSweepMove)];
}

export function toArrivalMove(candidate: CandidateTransfer): Move {
  const { txHash, source, payment, from, asset, amount } = candidate;
  return {
    txHash,
    kind: 'arrival',
    source,
    deposit: payment.addressBytes.toString('hex'),
    from: from ?? null,
    asset,
    amount: amount.toString(10),
    fee: '0',
  };
}

export function toSweepMove(sweep: SweepFact): Move {
  const { txHash, kind, source, payment, sweptBy, asset, merchantAmount, feeAmount } = sweep;
  return {
    txHash,
    kind,
    source,
    deposit: payment.addressBytes.toString('hex'),
    from: sweptBy ?? null,
    asset,
    amount: merchantAmount.toString(10),
    fee: feeAmount.toString(10),
  };
}

export class MoveSet {
  private readonly keys: ReadonlySet<string>;

  constructor(moves: readonly Move[]) {
    this.keys = new Set(moves.map(keyOf));
  }

  has(move: Move): boolean {
    return this.keys.has(keyOf(move));
  }
}

function keyOf({ txHash, kind, source, deposit, from, asset, amount, fee }: Move): string {
  return JSON.stringify([txHash, kind, source, deposit, from, asset, amount, fee]);
}
