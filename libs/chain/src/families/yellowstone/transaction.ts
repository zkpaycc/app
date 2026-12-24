import { base58 } from '@scure/base';
import type {
  InstructionMessage,
  TokenBalanceMessage,
  TransactionUpdateMessage,
} from './messages.js';

export interface YellowstoneInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  readonly data: Uint8Array;
}

export interface YellowstoneInnerInstruction extends YellowstoneInstruction {
  /** Depth of the call; a top-level instruction is at 1. */
  readonly stackHeight: number | null;
}

export interface YellowstoneTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner: string;
  readonly program: string;
  readonly amount: bigint;
}

export interface YellowstoneTransaction {
  readonly signature: string;
  /** Static keys, then the writable and the read-only keys loaded from lookup tables. */
  readonly accountKeys: readonly string[];
  readonly failed: boolean;
  readonly instructions: readonly YellowstoneInstruction[];
  readonly innerInstructions: readonly {
    readonly index: number;
    readonly instructions: readonly YellowstoneInnerInstruction[];
  }[];
  readonly preBalances: readonly bigint[];
  readonly postBalances: readonly bigint[];
  readonly preTokenBalances: readonly YellowstoneTokenBalance[];
  readonly postTokenBalances: readonly YellowstoneTokenBalance[];
}

/** Throws when the provider left out anything a payment or a sweep is read from. */
export function toYellowstoneTransaction({
  slot,
  transaction: info,
}: TransactionUpdateMessage): YellowstoneTransaction {
  const message = info?.transaction?.message;
  const meta = info?.meta;
  if (info === undefined || message === undefined || meta === undefined) {
    throw new Error(`Solana block ${String(slot)} has an incomplete transaction`);
  }
  if (meta.innerInstructionsNone) {
    throw new Error(`Solana block ${String(slot)} has a transaction without inner instructions`);
  }

  return {
    signature: base58.encode(info.signature),
    accountKeys: [
      ...message.accountKeys,
      ...meta.loadedWritableAddresses,
      ...meta.loadedReadonlyAddresses,
    ].map((key) => base58.encode(key)),
    failed: meta.err !== undefined,
    instructions: message.instructions.map(toInstruction),
    innerInstructions: meta.innerInstructions.map(({ index, instructions }) => ({
      index,
      instructions: instructions.map((instruction) => ({
        ...toInstruction(instruction),
        stackHeight: instruction.stackHeight ?? null,
      })),
    })),
    preBalances: meta.preBalances,
    postBalances: meta.postBalances,
    preTokenBalances: meta.preTokenBalances.map(toTokenBalance),
    postTokenBalances: meta.postTokenBalances.map(toTokenBalance),
  };
}

function toInstruction({ programIdIndex, accounts, data }: InstructionMessage): YellowstoneInstruction {
  return { programIdIndex, accounts: [...accounts], data };
}

function toTokenBalance(balance: TokenBalanceMessage): YellowstoneTokenBalance {
  const { accountIndex, mint, owner, programId, uiTokenAmount } = balance;
  if (!uiTokenAmount?.amount) throw new Error(`Token balance of ${mint} has no amount`);
  return { accountIndex, mint, owner, program: programId, amount: BigInt(uiTokenAmount.amount) };
}
