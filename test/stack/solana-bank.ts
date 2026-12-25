import {
  address,
  appendTransactionMessageInstructions,
  createTransactionMessage,
  getBase64EncodedWireTransaction,
  getSignatureFromTransaction,
  pipe,
  setTransactionMessageFeePayerSigner,
  setTransactionMessageLifetimeUsingBlockhash,
  signTransactionMessageWithSigners,
  type Address,
  type Instruction,
  type KeyPairSigner,
  type Rpc,
  type SolanaRpcApi,
} from '@solana/kit';
import { getTransferSolInstruction } from '@solana-program/system';
import {
  TOKEN_PROGRAM_ADDRESS,
  findAssociatedTokenPda,
  getCreateAssociatedTokenIdempotentInstruction,
  getMintToInstruction,
} from '@solana-program/token';
import { vi } from 'vitest';
import type { Transfer } from './local-chain.js';

export const USDC = address('4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU');

const CONFIRMED_WITHIN_MS = 30_000;
const LOOKS_AGAIN_AFTER_MS = 200;

export class SolanaBank {
  constructor(
    private readonly rpc: Rpc<SolanaRpcApi>,
    private readonly wallet: KeyPairSigner,
  ) {}

  async pay(...transfers: readonly Transfer[]): Promise<void> {
    const instructions = await Promise.all(transfers.map((transfer) => this.transfer(transfer)));
    await this.send(instructions.flat());
  }

  private async transfer({ to, coin, amount }: Transfer): Promise<Instruction[]> {
    const owner = address(to);
    if (coin === 'native') {
      return [getTransferSolInstruction({ source: this.wallet, destination: owner, amount })];
    }
    const token = await usdcAccountOf(owner);
    return [
      getCreateAssociatedTokenIdempotentInstruction({
        payer: this.wallet,
        ata: token,
        owner,
        mint: USDC,
      }),
      getMintToInstruction({ mint: USDC, token, mintAuthority: this.wallet, amount }),
    ];
  }

  private async send(instructions: readonly Instruction[]): Promise<void> {
    const { value: blockhash } = await this.rpc
      .getLatestBlockhash({ commitment: 'confirmed' })
      .send();
    const transaction = await signTransactionMessageWithSigners(
      pipe(
        createTransactionMessage({ version: 0 }),
        (message) => setTransactionMessageFeePayerSigner(this.wallet, message),
        (message) => setTransactionMessageLifetimeUsingBlockhash(blockhash, message),
        (message) => appendTransactionMessageInstructions(instructions, message),
      ),
    );
    const signature = getSignatureFromTransaction(transaction);
    await this.rpc
      .sendTransaction(getBase64EncodedWireTransaction(transaction), {
        encoding: 'base64',
        preflightCommitment: 'confirmed',
      })
      .send();
    const { err } = await vi.waitUntil(
      async () => {
        const { value } = await this.rpc.getSignatureStatuses([signature]).send();
        const [status] = value;
        return status?.confirmationStatus === 'processed' ? null : status;
      },
      { timeout: CONFIRMED_WITHIN_MS, interval: LOOKS_AGAIN_AFTER_MS },
    );
    if (err !== null) throw new Error(`Transaction ${signature} failed`);
  }
}

export async function usdcAccountOf(owner: Address): Promise<Address> {
  const [account] = await findAssociatedTokenPda({
    owner,
    mint: USDC,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
  });
  return account;
}
