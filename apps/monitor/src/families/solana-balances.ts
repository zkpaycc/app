import type { SolanaToken } from './solana-payment-account.js';

export interface SolanaTokenBalance {
  readonly accountIndex: number;
  readonly amount: bigint;
}

/** Nodes can leave out the owner and the token program. */
export interface SolanaOwnedTokenBalance extends SolanaTokenBalance {
  readonly mint: string;
  readonly owner?: string | undefined;
  readonly program?: string | undefined;
}

/** The balances before and after a transaction, in the order of its accounts. */
export interface SolanaBalances<TokenBalance extends SolanaTokenBalance = SolanaTokenBalance> {
  /** Static keys, then the writable and the read-only keys loaded from lookup tables. */
  readonly accountKeys: readonly string[];
  readonly preBalances: readonly bigint[];
  readonly postBalances: readonly bigint[];
  readonly preTokenBalances: readonly TokenBalance[];
  readonly postTokenBalances: readonly TokenBalance[];
}

export interface SolanaBalanceChange {
  readonly account: string;
  /** The account itself for SOL. */
  readonly owner: string;
  /** `null` for SOL. */
  readonly token: SolanaToken | null;
  readonly amount: bigint;
}

type AmountByAccount = Map<string, bigint>;

/**
 * Lists what every account of a transaction gained or lost. Throws when a balance is missing, or
 * whose it is, because a payment in it would go unseen.
 */
export function listBalanceChanges(
  balances: SolanaBalances<SolanaOwnedTokenBalance>,
): SolanaBalanceChange[] {
  const { accountKeys, preBalances, postBalances, preTokenBalances, postTokenBalances } = balances;
  const lamportsBefore = lamportsByAccount(accountKeys, preBalances);
  const lamports = [...lamportsByAccount(accountKeys, postBalances)].map(([account, after]) => ({
    account,
    owner: account,
    token: null,
    amount: after - (lamportsBefore.get(account) ?? 0n),
  }));

  const tokensBefore = tokensByAccount(accountKeys, preTokenBalances);
  const tokens = postTokenBalances.map(({ accountIndex, mint, owner, program, amount: after }) => {
    if (!owner || !program) {
      throw new Error(`Solana balance of mint ${mint} does not name its owner or token program`);
    }
    const account = accountAt(accountKeys, accountIndex);
    const amount = after - (tokensBefore.get(account) ?? 0n);
    return { account, owner, token: { mint, program }, amount };
  });
  return [...lamports, ...tokens];
}

export function lamportsByAccount(
  accountKeys: readonly string[],
  balances: readonly bigint[],
): AmountByAccount {
  if (balances.length !== accountKeys.length) {
    throw new Error(
      `Solana transaction has ${String(balances.length)} balances for ${String(accountKeys.length)} accounts`,
    );
  }
  return new Map(balances.map((amount, index) => [accountAt(accountKeys, index), amount]));
}

export function tokensByAccount(
  accountKeys: readonly string[],
  balances: readonly SolanaTokenBalance[],
): AmountByAccount {
  return new Map(
    balances.map(({ accountIndex, amount }) => [accountAt(accountKeys, accountIndex), amount]),
  );
}

export function accountAt(accountKeys: readonly string[], index: number): string {
  const account = accountKeys[index];
  if (account === undefined) throw new Error(`Solana transaction has no account ${String(index)}`);
  return account;
}
