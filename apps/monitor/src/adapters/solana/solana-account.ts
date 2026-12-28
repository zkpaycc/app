import { decodeSolanaPubkeyRaw, deriveSolanaAta } from '@zkpay/sdk/solana';

export interface SolanaToken {
  readonly mint: string;
  /** The token program that owns the mint and its accounts. */
  readonly program: string;
}

/** An account in which a deposit address holds funds. */
export interface SolanaHolding {
  readonly deposit: string;
  /** The address itself for SOL, a token account it owns for a token. */
  readonly account: string;
  /** `null` for SOL. */
  readonly token: SolanaToken | null;
}

/**
 * Tells whether an account is the canonical receiving account for a deposit address.
 * An address can own any number of token accounts, but only the associated token account (ATA)
 * is the canonical receiving address.
 */
export function isCanonicalSolanaAccount({ deposit, account, token }: SolanaHolding): boolean {
  if (token === null) return account === deposit;
  const associated = deriveSolanaAta(
    decodeSolanaPubkeyRaw(deposit),
    decodeSolanaPubkeyRaw(token.program),
    decodeSolanaPubkeyRaw(token.mint),
  );
  return account === associated.address;
}
