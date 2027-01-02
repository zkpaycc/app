import {
  address,
  appendTransactionMessageInstructions,
  compileTransaction,
  createTransactionMessage,
  getCompiledTransactionMessageDecoder,
  getSignatureFromTransaction,
  getTransactionEncoder,
  pipe,
  setTransactionMessageComputeUnitLimit,
  setTransactionMessageComputeUnitPrice,
  setTransactionMessageFeePayer,
  setTransactionMessageLifetimeUsingBlockhash,
  signatureBytes,
  type Address,
  type BlockhashLifetimeConstraint,
  type Instruction,
  type Transaction,
  type TransactionWithBlockhashLifetime,
} from '@solana/kit';
import { deriveSolanaAta, formatSolanaAddress, parseSolanaAddress } from '@zkpay/chains/solana';
import {
  getCreateAssociatedTokenIdempotentInstruction,
  getSweepNativeInstruction,
  getSweepTokenInstruction,
} from '@zkpay/chains/solana/sweep';
import type { TransferItem as DueBalance } from '../../core/adapter.js';
import type { ComputeBudget } from './solana-fees.js';

const TOKEN_ASSET = '/token:';

export interface SweepParties {
  readonly program: Address;
  readonly treasury: Address;
  readonly wallet: Address;
}

export interface SweepCall {
  readonly instructions: readonly Instruction[];
  readonly opens: Address | null;
}

export type SweepTransaction = Transaction & TransactionWithBlockhashLifetime;

export function mintOf({ asset }: DueBalance): Address | null {
  const start = asset.indexOf(TOKEN_ASSET);
  return start === -1 ? null : address(asset.slice(start + TOKEN_ASSET.length));
}

export function sweepCoin(
  { digest, depositAddress, destination }: DueBalance,
  { program, treasury }: SweepParties,
): SweepCall {
  const instruction = getSweepNativeInstruction(
    {
      deposit: address(depositAddress),
      destination: address(formatSolanaAddress(destination)),
      treasury,
      digest,
    },
    { programAddress: program },
  );
  return { instructions: [instruction], opens: null };
}

export function destinationAtaOf(
  destination: Uint8Array,
  mint: Address,
  tokenProgram: Address,
): Address {
  const { address: account } = deriveSolanaAta(
    destination,
    parseSolanaAddress(tokenProgram),
    parseSolanaAddress(mint),
  );
  return address(account);
}

export function sweepToken(
  { digest, depositAddress, destination }: DueBalance,
  { program, treasury, wallet }: SweepParties,
  {
    mint,
    tokenProgram,
    createDestinationAta = true,
  }: {
    readonly mint: Address;
    readonly tokenProgram: Address;
    readonly createDestinationAta?: boolean;
  },
): SweepCall {
  const merchant = address(formatSolanaAddress(destination));
  const destinationAta = destinationAtaOf(destination, mint, tokenProgram);
  const sweep = getSweepTokenInstruction(
    {
      deposit: address(depositAddress),
      depositTokenAccount: destinationAtaOf(parseSolanaAddress(depositAddress), mint, tokenProgram),
      mint,
      destination: merchant,
      destinationAta,
      treasuryAta: destinationAtaOf(parseSolanaAddress(treasury), mint, tokenProgram),
      tokenProgram,
      digest,
    },
    { programAddress: program },
  );
  if (!createDestinationAta) {
    return { instructions: [sweep], opens: null };
  }
  const opening = getCreateAssociatedTokenIdempotentInstruction({
    payer: wallet,
    ata: destinationAta,
    owner: merchant,
    mint,
    tokenProgram,
  });
  return { instructions: [opening, sweep], opens: destinationAta };
}

export function compileSweep(
  { instructions }: SweepCall,
  options: {
    readonly wallet: Address;
    readonly lifetime: BlockhashLifetimeConstraint;
    readonly budget: ComputeBudget;
  },
): SweepTransaction {
  const { wallet, lifetime, budget } = options;
  return pipe(
    createTransactionMessage({ version: 0 }),
    (message) => setTransactionMessageFeePayer(wallet, message),
    (message) => setTransactionMessageLifetimeUsingBlockhash(lifetime, message),
    (message) => setTransactionMessageComputeUnitLimit(budget.units, message),
    (message) => setTransactionMessageComputeUnitPrice(budget.price, message),
    (message) => appendTransactionMessageInstructions(instructions, message),
    compileTransaction,
  );
}

export function accountsOf({ messageBytes }: SweepTransaction): readonly Address[] {
  return getCompiledTransactionMessageDecoder().decode(messageBytes).staticAccounts;
}

export function encodeSigned(
  { messageBytes }: SweepTransaction,
  wallet: Address,
  signature: Uint8Array,
): { readonly rawTx: Buffer; readonly txHash: string } {
  const signed = { messageBytes, signatures: { [wallet]: signatureBytes(signature) } };
  return {
    rawTx: Buffer.from(getTransactionEncoder().encode(signed)),
    txHash: getSignatureFromTransaction(signed),
  };
}
