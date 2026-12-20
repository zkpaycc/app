export {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  deriveSolanaAta,
  deriveSolanaDepositPda,
  formatSolanaAddress,
  parseSolanaAddress,
} from '@zkpay/family-solana';

export function eip155AddressToLower(address: string): string {
  return address.toLowerCase();
}
