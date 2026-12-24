import { decodeSolanaPubkeyRaw, deriveSolanaAta } from '@zkpay/family-solana';

export interface SolanaToken {
  readonly mint: string;
  /** The token program that owns the mint and its accounts. */
  readonly program: string;
}

/** An account in which a deposit holds funds. */
export interface SolanaHolding {
  readonly deposit: string;
  /** The deposit itself for SOL, a token account it owns for a token. */
  readonly account: string;
  /** `null` for SOL. */
  readonly token: SolanaToken | null;
}

/**
 * Tells whether an account counts for the payment. A deposit can own any number of token accounts
 * and the program sweeps each of them, but only the associated one is where payers are sent.
 * Credits, sweeps and held payouts must all go by this, or money in one account would settle another.
 */
export function isPaymentAccount({ deposit, account, token }: SolanaHolding): boolean {
  if (token === null) return account === deposit;
  const associated = deriveSolanaAta(
    decodeSolanaPubkeyRaw(deposit),
    decodeSolanaPubkeyRaw(token.program),
    decodeSolanaPubkeyRaw(token.mint),
  );
  return account === associated.address;
}
