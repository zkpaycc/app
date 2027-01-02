import type { CompanyAnswer } from '@app/chain';
import { mapConcurrently, type StructuredLogger } from '@app/domain';
import type { BlockHeader, BlockScanner, TransactionView } from './adapter.js';
import type { BlockProcessor } from './block-processor.js';
import { MoveSet, listMoves, type Move } from './moves.js';

const CONCURRENT_TRANSACTIONS = 6;
const OVERDUE_AFTER_MS = 5 * 60_000;

export type CheckedBlock = Pick<BlockHeader, 'number' | 'hash' | 'time'>;

interface Transaction<M extends Move = Move> {
  readonly txHash: string;
  readonly moves: readonly M[];
}

interface Opinion {
  /** Whether the node shows every move of the transaction, in the same block. */
  readonly isHere: boolean;
  readonly isFinal: boolean;
  readonly foundAt: bigint | undefined;
}

type Verdict =
  | { readonly status: 'confirmed' | 'disputed' | 'open' }
  | { readonly status: 'dropped'; readonly foundAt: readonly bigint[] };

export type JudgedTransaction<M extends Move> = Transaction<M> &
  (Verdict | { readonly status: 'unknown'; readonly error: unknown });

export interface UnprovenTransaction {
  readonly txHash: string;
  readonly isDenied: boolean;
}

export interface TransactionCheckOptions {
  readonly scanner: Pick<BlockScanner, 'viewTransaction'>;
  readonly processor: BlockProcessor;
}

/** One company alone could invent a payment, so its word counts only when all others are down. */
export class TransactionCheck {
  constructor(private readonly options: TransactionCheckOptions) {}

  /** The transactions that no other company than the one of `sender` shows, though one is up. */
  async listUnproven(
    block: CheckedBlock,
    moves: readonly Move[],
    sender: string,
  ): Promise<readonly UnprovenTransaction[]> {
    const unproven = await mapConcurrently(
      byTransaction(moves),
      CONCURRENT_TRANSACTIONS,
      (transaction) => this.findProof(block, transaction, sender),
    );
    return unproven.filter((transaction) => transaction !== null);
  }

  judge<M extends Move>(
    block: CheckedBlock,
    moves: readonly M[],
  ): Promise<readonly JudgedTransaction<M>[]> {
    return mapConcurrently(
      byTransaction(moves),
      CONCURRENT_TRANSACTIONS,
      async (transaction) => {
        try {
          return { ...transaction, ...(await this.reachVerdict(block, transaction)) };
        } catch (error) {
          return { ...transaction, status: 'unknown', error };
        }
      },
    );
  }

  private async findProof(
    block: CheckedBlock,
    transaction: Transaction,
    sender: string,
  ): Promise<UnprovenTransaction | null> {
    const { txHash } = transaction;
    let isDenied = false;
    let mayAnswerLater = false;
    for await (const answer of this.hearOpinions(block, transaction, sender)) {
      if (answer.status !== 'answered') mayAnswerLater ||= answer.status === 'failed';
      else if (answer.value.isHere) return null;
      else isDenied = true;
    }
    return isDenied || mayAnswerLater ? { txHash, isDenied } : null;
  }

  /** Two companies decide. One is enough when all others are down, but not to drop a payment. */
  private async reachVerdict(block: CheckedBlock, transaction: Transaction): Promise<Verdict> {
    const showing: Opinion[] = [];
    const denying: Opinion[] = [];
    const reasons: string[] = [];
    let mayAnswerLater = false;
    let isOpen = false;
    for await (const answer of this.hearOpinions(block, transaction)) {
      if (answer.status !== 'answered') {
        reasons.push(String(answer.reason));
        mayAnswerLater ||= answer.status === 'failed';
      } else if (answer.value.isFinal) {
        (answer.value.isHere ? showing : denying).push(answer.value);
      } else {
        isOpen = true;
      }
      if (showing.length === 2) return { status: 'confirmed' };
      if (denying.length === 2) return toDropped(denying);
    }
    if (isOpen) return { status: isOverdue(block) ? 'disputed' : 'open' };
    if (showing.length === 1 && denying.length === 1) return { status: 'disputed' };
    if (showing.length === 1 && !mayAnswerLater) return { status: 'confirmed' };
    if (denying.length === 1 && reasons.length === 0) return toDropped(denying);
    throw new Error(`Too few providers answer for ${transaction.txHash}: ${reasons.join('; ')}`);
  }

  private async *hearOpinions(
    block: CheckedBlock,
    { txHash, moves }: Transaction,
    besides?: string,
  ): AsyncGenerator<CompanyAnswer<Opinion>> {
    const { scanner, processor } = this.options;
    const question = { txHash, height: block.number, besides };
    for await (const answer of scanner.viewTransaction(question)) {
      if (answer.status !== 'answered') {
        yield answer;
        continue;
      }
      const view = answer.value;
      const shown = view.found && new MoveSet(listMoves(await processor.match(view.found)));
      const isHere =
        isInBlock(block, view.found) && moves.every((move) => shown?.has(move) === true);
      yield { status: 'answered', value: toOpinion(block, view, isHere) };
    }
  }
}

export function reportDispute(logger: StructuredLogger, height: bigint, txHash: string): void {
  logger.warn('monitor_payment_disputed', { block: height.toString(10), tx_hash: txHash });
}

function byTransaction<M extends Move>(moves: readonly M[]): readonly Transaction<M>[] {
  return [...Map.groupBy(moves, ({ txHash }) => txHash)].map(([txHash, ofTransaction]) => ({
    txHash,
    moves: ofTransaction,
  }));
}

function isInBlock({ number, hash, time }: CheckedBlock, found: TransactionView['found']): boolean {
  return (
    found?.height === number &&
    (found.blockHash ?? hash) === hash &&
    found.time?.getTime() === time.getTime()
  );
}

function toOpinion(
  { number }: CheckedBlock,
  { finalHeight, found }: TransactionView,
  isHere: boolean,
): Opinion {
  const foundAt = found?.height;
  return { isHere, isFinal: finalHeight >= number && finalHeight >= (foundAt ?? 0n), foundAt };
}

/** A block this old is final everywhere, so a provider that says otherwise is wrong. */
function isOverdue({ time }: CheckedBlock): boolean {
  return Date.now() - time.getTime() > OVERDUE_AFTER_MS;
}

function toDropped(denying: readonly Opinion[]): Verdict {
  const foundAt = denying
    .map((opinion) => opinion.foundAt)
    .filter((height) => height !== undefined);
  return { status: 'dropped', foundAt };
}
