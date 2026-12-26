import type { StructuredLogger } from '@app/domain';
import {
  buildSolanaBalanceSource,
  buildSolanaDeferredSource,
  buildSolanaSweepSource,
  type BlockHeader,
  type CandidateTransfer,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
  type WatchedPayment,
} from './adapter.js';
import type { SolanaBalanceChange } from './solana-balances.js';
import { isPaymentAccount, type SolanaToken } from './solana-payment-account.js';
import type { SolanaSweep } from './solana-sweeps.js';

/** What records are read from, in the same form whether a block was fetched or streamed. */
export interface SuccessfulTransaction {
  readonly txHash: string;
  readonly accountKeys: readonly string[];
  readonly changes: readonly SolanaBalanceChange[];
  readonly sweeps: readonly SolanaSweep[];
}

type ReadTransaction = SuccessfulTransaction & {
  readonly credits: readonly SolanaBalanceChange[];
};

/** Turns the successful transactions of a block into the payments and sweeps to store. */
export class SolanaRecordReader {
  constructor(
    private readonly network: string,
    private readonly logger: StructuredLogger,
  ) {}

  async read(
    header: BlockHeader,
    transactions: readonly SuccessfulTransaction[],
    payments: PaymentLookup,
  ): Promise<ScannedBlock> {
    const read = transactions.map((tx) => ({ ...tx, credits: [...listCredits(tx)] }));
    const watched = await payments.byAddress(
      read.flatMap(({ credits, sweeps }) => [
        ...credits.map(({ owner }) => owner),
        ...sweeps.map(({ deposit }) => deposit),
      ]),
    );
    return {
      header,
      candidates: read.flatMap((tx) => this.toCandidates(tx, watched)),
      sweepFacts: read.flatMap((tx) => this.toSweepFacts(tx, watched)),
    };
  }

  private toCandidates(
    { txHash, accountKeys, credits }: ReadTransaction,
    watched: ReadonlyMap<string, WatchedPayment>,
  ): CandidateTransfer[] {
    return credits.flatMap(({ owner, account, amount, token }) => {
      const payment = watched.get(owner);
      if (payment === undefined) return [];
      if (!isPaymentAccount({ deposit: owner, account, token })) {
        this.logger.warn('monitor_other_token_account_paid', {
          network: this.network,
          deposit: owner,
          mint: token?.mint,
          account,
          tx_hash: txHash,
        });
        return [];
      }
      return [
        {
          txHash,
          source: buildSolanaBalanceSource(account),
          payment,
          from: `${this.network}:${feePayerOf(accountKeys)}`,
          asset: this.assetId(token),
          amount,
          method: 'delta',
        },
      ];
    });
  }

  private toSweepFacts(
    { txHash, accountKeys, sweeps }: ReadTransaction,
    watched: ReadonlyMap<string, WatchedPayment>,
  ): SweepFact[] {
    const facts: SweepFact[] = [];
    const seen = new Map<string, number>();
    for (const sweep of sweeps) {
      const { kind, deposit, token } = sweep;
      const payment = watched.get(deposit);
      if (payment === undefined || !isPaymentAccount(sweep)) continue;

      const ordinal = (seen.get(`${kind}:${deposit}`) ?? 0) + 1;
      seen.set(`${kind}:${deposit}`, ordinal);
      const common = {
        txHash,
        payment,
        asset: this.assetId(token),
        sweptBy: feePayerOf(accountKeys),
      };
      facts.push(
        kind === 'swept'
          ? {
              ...common,
              kind,
              source: buildSolanaSweepSource(deposit, ordinal),
              merchantAmount: sweep.merchantAmount,
              feeAmount: sweep.feeAmount,
              feeTo: sweep.feeAmount > 0n ? 'treasury' : 'destination',
            }
          : {
              ...common,
              kind,
              source: buildSolanaDeferredSource(deposit, ordinal),
              merchantAmount: sweep.amountHeld,
              feeAmount: 0n,
            },
      );
    }
    return facts;
  }

  private assetId(token: SolanaToken | null): string {
    return token === null ? `${this.network}/slip44:501` : `${this.network}/token:${token.mint}`;
  }
}

/** An account gained what its balance grew by plus what the transaction swept out of it. */
function* listCredits({ changes, sweeps }: SuccessfulTransaction): Generator<SolanaBalanceChange> {
  for (const change of changes) {
    const amount = change.amount + sweptOutOf(change.account, sweeps);
    if (amount > 0n) yield { ...change, amount };
  }
}

function feePayerOf([feePayer]: readonly string[]): string {
  if (feePayer === undefined) throw new Error('Solana transaction has no fee payer');
  return feePayer;
}

function sweptOutOf(account: string, sweeps: readonly SolanaSweep[]): bigint {
  return sweeps.reduce(
    (total, sweep) =>
      sweep.kind === 'swept' && sweep.account === account
        ? total + sweep.merchantAmount + sweep.feeAmount
        : total,
    0n,
  );
}
