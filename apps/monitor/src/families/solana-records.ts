import type { StructuredLogger } from '@app/domain';
import {
  buildSolanaDeferredSource,
  buildSolanaDeltaSource,
  type BlockHeader,
  type CandidateTransfer,
  type PaymentLookup,
  type ScannedBlock,
  type SweepFact,
  type WatchedPayment,
} from './adapter.js';
import { isPaymentAccount, type SolanaToken } from './solana-payment-account.js';
import type { SolanaSweep, SolanaTokenBalance } from './solana-sweeps.js';

export interface SolanaOwnedTokenBalance extends SolanaTokenBalance {
  readonly mint: string;
  readonly owner?: string | undefined;
  /** The token program. Nodes can leave it out. */
  readonly program?: string | undefined;
}

/** What payments are read from, in the same form whether a block was fetched or streamed. */
export interface SolanaBalanceChanges {
  readonly accountKeys: readonly string[];
  readonly preBalances: readonly bigint[];
  readonly postBalances: readonly bigint[];
  readonly preTokenBalances: readonly SolanaOwnedTokenBalance[];
  readonly postTokenBalances: readonly SolanaOwnedTokenBalance[];
}

export interface SuccessfulTransaction {
  readonly txHash: string;
  readonly changes: SolanaBalanceChanges;
  readonly sweeps: readonly SolanaSweep[];
}

type ReadTransaction = SuccessfulTransaction & { readonly credits: readonly AccountCredit[] };

interface AccountCredit {
  readonly owner: string;
  readonly account: string;
  /** `null` for SOL. */
  readonly tokenBalance: SolanaOwnedTokenBalance | null;
  readonly amount: bigint;
}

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
    { txHash, changes, credits }: ReadTransaction,
    watched: ReadonlyMap<string, WatchedPayment>,
  ): CandidateTransfer[] {
    return credits.flatMap(({ owner, account, amount, tokenBalance }) => {
      const payment = watched.get(owner);
      if (payment === undefined) return [];
      const token = tokenBalance === null ? null : toToken(tokenBalance);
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
          source: buildSolanaDeltaSource(account),
          payment,
          from: `${this.network}:${feePayerOf(changes)}`,
          asset: this.assetId(token),
          amount,
          internal: false,
          method: 'delta',
        },
      ];
    });
  }

  private toSweepFacts(
    { txHash, changes, sweeps }: ReadTransaction,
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
        sweptBy: feePayerOf(changes),
      };
      facts.push(
        kind === 'swept'
          ? {
              ...common,
              kind,
              source: buildSolanaDeltaSource(deposit, ordinal),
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
function* listCredits({ changes, sweeps }: SuccessfulTransaction): Generator<AccountCredit> {
  const { accountKeys, preBalances, postBalances, preTokenBalances, postTokenBalances } = changes;
  for (const [i, account] of accountKeys.entries()) {
    const amount = (postBalances[i] ?? 0n) - (preBalances[i] ?? 0n) + sweptOutOf(account, sweeps);
    if (amount > 0n) yield { owner: account, account, tokenBalance: null, amount };
  }

  const tokensBefore = new Map(preTokenBalances.map((b) => [b.accountIndex, b.amount]));
  for (const tokenBalance of postTokenBalances) {
    const { accountIndex, owner, amount: after } = tokenBalance;
    const account = accountKeys[accountIndex];
    if (owner === undefined || account === undefined) continue;
    const amount = after - (tokensBefore.get(accountIndex) ?? 0n) + sweptOutOf(account, sweeps);
    if (amount > 0n) yield { owner, account, tokenBalance, amount };
  }
}

/** Refuses a balance without its token program: the associated account cannot be told without it. */
function toToken({ mint, program }: SolanaOwnedTokenBalance): SolanaToken {
  if (!program) throw new Error(`Solana balance of mint ${mint} does not name its token program`);
  return { mint, program };
}

function feePayerOf({ accountKeys: [feePayer] }: SolanaBalanceChanges): string {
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
