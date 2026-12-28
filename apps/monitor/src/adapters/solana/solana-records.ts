import type {
  BlockData,
  BlockHeader,
  BlockSettlement,
  BlockTransfer,
} from '../../core/adapter.js';
import { isCanonicalSolanaAccount, type SolanaToken } from './solana-account.js';
import type { SolanaBalanceChange } from './solana-balances.js';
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

/** Turns the successful transactions of a Solana block into pure generic `BlockData`. */
export class SolanaRecordReader {
  constructor(private readonly network: string) {}

  read(header: BlockHeader, transactions: readonly SuccessfulTransaction[]): BlockData {
    const read = transactions.map((tx) => ({ ...tx, credits: [...listCredits(tx)] }));
    return {
      header,
      transfers: read.flatMap((tx) => this.toTransfers(tx)),
      settlements: read.flatMap((tx) => this.toSettlements(tx)),
    };
  }

  private toTransfers({ txHash, accountKeys, credits }: ReadTransaction): BlockTransfer[] {
    const from = `${this.network}:${feePayerOf(accountKeys)}`;
    return credits.map(({ owner, account, amount, token }) => ({
      txHash,
      source: buildSolanaBalanceSource(account),
      to: owner,
      from,
      asset: this.assetId(token),
      amount,
      method: 'delta',
      ...(token === null
        ? {}
        : {
            accountRef: {
              account,
              assetRef: token.mint,
              qualifier: token.program,
            },
          }),
    }));
  }

  private toSettlements({ txHash, accountKeys, sweeps }: ReadTransaction): BlockSettlement[] {
    const settlements: BlockSettlement[] = [];
    const seen = new Map<string, number>();
    const executor = feePayerOf(accountKeys);

    for (const sweep of sweeps) {
      if (!isCanonicalSolanaAccount(sweep)) continue;
      const { kind, deposit, token } = sweep;
      const ordinal = (seen.get(`${kind}:${deposit}`) ?? 0) + 1;
      seen.set(`${kind}:${deposit}`, ordinal);
      const common = {
        txHash,
        address: deposit,
        asset: this.assetId(token),
        executor,
      };
      settlements.push(
        kind === 'swept'
          ? {
              ...common,
              kind: 'settled',
              source: buildSolanaSweepSource(deposit, ordinal),
              payoutAmount: sweep.merchantAmount,
              feeAmount: sweep.feeAmount,
              feeTo: sweep.feeAmount > 0n ? 'treasury' : 'destination',
            }
          : {
              ...common,
              kind: 'deferred',
              source: buildSolanaDeferredSource(deposit, ordinal),
              payoutAmount: sweep.amountHeld,
              feeAmount: 0n,
            },
      );
    }
    return settlements;
  }

  private assetId(token: SolanaToken | null): string {
    return token === null ? `${this.network}/slip44:501` : `${this.network}/token:${token.mint}`;
  }
}

function creditKey({ account, token }: SolanaBalanceChange): string {
  return token === null ? `${account}:native` : `${account}:${token.program}:${token.mint}`;
}

function listCredits({ changes, sweeps }: SuccessfulTransaction): SolanaBalanceChange[] {
  const totals = new Map<string, SolanaBalanceChange>();
  const add = (entry: SolanaBalanceChange): void => {
    const key = creditKey(entry);
    const current = totals.get(key);
    totals.set(key, {
      ...entry,
      amount: (current?.amount ?? 0n) + entry.amount,
    });
  };
  for (const change of changes) add(change);
  for (const sweep of sweeps) {
    if (sweep.kind !== 'swept') continue;
    add({
      owner: sweep.deposit,
      account: sweep.account,
      token: sweep.token,
      amount: sweep.merchantAmount + sweep.feeAmount,
    });
  }
  return [...totals.values()].filter(({ amount }) => amount > 0n);
}

function feePayerOf([feePayer]: readonly string[]): string {
  if (feePayer === undefined) throw new Error('Solana transaction has no fee payer');
  return feePayer;
}

// Source keys are part of a transfer's identity in storage, so their format is frozen.

function buildSolanaBalanceSource(account: string): string {
  return `delta:${account}`;
}

/** `ordinal` tells apart several sweeps of one deposit in the same transaction. */
function buildSolanaSweepSource(deposit: string, ordinal: number): string {
  return withOrdinal(`delta:${deposit}`, ordinal);
}

function buildSolanaDeferredSource(deposit: string, ordinal: number): string {
  return withOrdinal(`deferred:${deposit}`, ordinal);
}

function withOrdinal(source: string, ordinal: number): string {
  return ordinal === 1 ? source : `${source}:${String(ordinal)}`;
}
