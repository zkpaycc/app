import { decodeSolanaPubkeyRaw, deriveSolanaAta } from '@zkpay/chains/solana';

export interface SolanaToken {
  readonly mint: string;
  readonly program: string;
}

export interface SolanaHolding {
  readonly deposit: string;
  readonly account: string;
  readonly token: SolanaToken | null;
}

/** An address can own any number of token accounts, but only the associated one counts. */
export function isCanonicalSolanaAccount({ deposit, account, token }: SolanaHolding): boolean {
  if (token === null) return account === deposit;
  const associated = deriveSolanaAta(
    decodeSolanaPubkeyRaw(deposit),
    decodeSolanaPubkeyRaw(token.program),
    decodeSolanaPubkeyRaw(token.mint),
  );
  return account === associated.address;
}
