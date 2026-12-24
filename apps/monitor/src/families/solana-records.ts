import { createLogger, type StructuredLogger } from '@app/domain';
import { decodeSolanaPubkeyRaw } from '@zkpay/family-solana';
import { LruCache } from '../bloom.js';
import {
  buildSolanaDeferredSource,
  buildSolanaDeltaSource,
  type BlockHeader,
  type CandidateTransfer,
  type SweepFact,
  type WatchSet,
} from './adapter.js';
import {
  isPaymentAccount,
  type SolanaHolding,
  type SolanaToken,
} from './solana-payment-account.js';
import type { SolanaSweep, SolanaTokenBalance } from './solana-sweeps.js';

const WARNED_ACCOUNTS_SIZE = 10_000;

export interface SolanaOwnedTokenBalance extends SolanaTokenBalance {
  readonly mint: string;
  readonly owner?: string | undefined;
  /** The token program. Nodes can leave it out. */
  readonly program?: string | undefined;
}

/** What a payment is read from, in the same form whether a block was fetched or streamed. */
export interface SolanaBalanceChanges {
  readonly accountKeys: readonly string[];
  readonly preBalances: readonly bigint[];
  readonly postBalances: readonly bigint[];
  readonly preTokenBalances: readonly SolanaOwnedTokenBalance[];
  readonly postTokenBalances: readonly SolanaOwnedTokenBalance[];
}

export interface SolanaTransactionContext {
  readonly txHash: string;
  readonly header: BlockHeader;
}

export interface SolanaRecords {
  readonly candidates: readonly CandidateTransfer[];
  readonly sweepFacts: readonly SweepFact[];
}

interface AccountCredit {
  readonly owner: string;
  readonly account: string;
  /** `null` for SOL. */
  readonly tokenBalance: SolanaOwnedTokenBalance | null;
  readonly amount: bigint;
}

/** Turns one successful transaction into the payments and sweeps to store. */
export class SolanaRecordReader {
  private readonly warnedAccounts = new LruCache<string, true>(WARNED_ACCOUNTS_SIZE);

  constructor(
    private readonly network: string,
    private readonly logger: StructuredLogger = createLogger('monitor'),
  ) {}

  async read(
    context: SolanaTransactionContext,
    changes: SolanaBalanceChanges,
    sweeps: readonly SolanaSweep[],
    watch: WatchSet,
  ): Promise<SolanaRecords> {
    return {
      candidates: await this.readCredits(context, changes, sweeps, watch),
      sweepFacts: await this.toSweepFacts(context, changes, sweeps, watch),
    };
  }

  /** A deposit gained what its balance grew by plus what the transaction swept out of it. */
  private async readCredits(
    { txHash, header }: SolanaTransactionContext,
    changes: SolanaBalanceChanges,
    sweeps: readonly SolanaSweep[],
    watch: WatchSet,
  ): Promise<CandidateTransfer[]> {
    const candidates: CandidateTransfer[] = [];
    for (const credit of this.listCredits(changes, sweeps)) {
      if (!watch.mayContain(credit.owner)) continue;
      const watched = await watch.resolve(credit.owner);
      if (watched?.deposit !== credit.owner) continue;

      const { account, amount, tokenBalance } = credit;
      const token = tokenBalance === null ? null : toToken(tokenBalance);
      const holding = { deposit: watched.deposit, account, token };
      if (!isPaymentAccount(holding)) {
        this.warnOnce(holding, txHash);
        continue;
      }

      candidates.push({
        network: this.network,
        txHash,
        source: buildSolanaDeltaSource(account),
        blockNumber: header.number,
        blockHash: header.hash,
        blockTime: header.time,
        deposit: watched.deposit,
        depositBytes: watched.depositBytes,
        from: `${this.network}:${feePayerOf(changes)}`,
        asset: this.assetId(token),
        amount,
        succeeded: true,
        internal: false,
        method: 'delta',
      });
    }
    return candidates;
  }

  private warnOnce({ deposit, account, token }: SolanaHolding, txHash: string): void {
    if (this.warnedAccounts.get(account) === true) return;
    this.warnedAccounts.set(account, true);
    this.logger.warn('monitor_other_token_account_paid', {
      network: this.network,
      deposit,
      mint: token?.mint,
      account,
      tx_hash: txHash,
    });
  }

  private *listCredits(
    changes: SolanaBalanceChanges,
    sweeps: readonly SolanaSweep[],
  ): Generator<AccountCredit> {
    const { accountKeys, preBalances, postBalances, preTokenBalances, postTokenBalances } = changes;
    for (const [i, account] of accountKeys.entries()) {
      const amount =
        (postBalances[i] ?? 0n) - (preBalances[i] ?? 0n) + sweptOutOf(account, sweeps);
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

  private async toSweepFacts(
    { txHash, header }: SolanaTransactionContext,
    changes: SolanaBalanceChanges,
    sweeps: readonly SolanaSweep[],
    watch: WatchSet,
  ): Promise<SweepFact[]> {
    const facts: SweepFact[] = [];
    const seen = new Map<string, number>();
    for (const sweep of sweeps) {
      if ((await watch.resolve(sweep.deposit)) === undefined) continue;
      if (!isPaymentAccount(sweep)) continue;

      const { kind, deposit, token } = sweep;
      const ordinal = (seen.get(`${kind}:${deposit}`) ?? 0) + 1;
      seen.set(`${kind}:${deposit}`, ordinal);
      const common = {
        network: this.network,
        txHash,
        blockNumber: header.number,
        blockHash: header.hash,
        blockTime: header.time,
        deposit,
        depositBytes: decodeSolanaPubkeyRaw(deposit),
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
