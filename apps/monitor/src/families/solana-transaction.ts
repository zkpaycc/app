import { base58 } from '@scure/base';
import type {
  SolanaInnerInstruction,
  SolanaInstruction,
  SolanaTokenBalance,
  SolanaTransaction,
} from './solana-sweeps.js';

export interface RpcSolanaTokenBalance {
  readonly accountIndex: number;
  readonly mint: string;
  readonly owner?: string;
  readonly programId?: string;
  readonly uiTokenAmount: { readonly amount: string };
}

/**
 * Enough for every instruction a sweep is read from. Others can hold 10 KiB, which takes long to
 * decode, and anybody can put one next to a sweep.
 */
const MAX_DECODED_DATA_CHARS = 64;

interface RpcSolanaInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  readonly data: string;
}

interface RpcSolanaInnerInstruction extends RpcSolanaInstruction {
  readonly stackHeight?: number | null;
}

export interface RpcSolanaBalances {
  readonly err: unknown;
  readonly preBalances: readonly number[];
  readonly postBalances: readonly number[];
  readonly preTokenBalances?: readonly RpcSolanaTokenBalance[] | null;
  readonly postTokenBalances?: readonly RpcSolanaTokenBalance[] | null;
}

interface RpcSolanaTransactionMeta extends RpcSolanaBalances {
  readonly innerInstructions?:
    | readonly {
        readonly index: number;
        readonly instructions: readonly RpcSolanaInnerInstruction[];
      }[]
    | null;
  readonly loadedAddresses?: {
    readonly writable: readonly string[];
    readonly readonly: readonly string[];
  };
}

/** The fields read from `getTransaction`, or from `getBlock` with all details, with `encoding: 'json'`. */
export interface RpcSolanaTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly message: {
      readonly accountKeys: readonly string[];
      readonly instructions: readonly RpcSolanaInstruction[];
    };
  };
  readonly meta: RpcSolanaTransactionMeta | null;
}

/** Tells whether two records of a transaction describe the same execution. */
export function hasSameBalances(a: RpcSolanaBalances, b: RpcSolanaBalances): boolean {
  return balanceKey(a) === balanceKey(b);
}

function balanceKey(meta: RpcSolanaBalances): string {
  return JSON.stringify([
    meta.err === null,
    meta.preBalances,
    meta.postBalances,
    tokenBalanceKeys(meta.preTokenBalances),
    tokenBalanceKeys(meta.postTokenBalances),
  ]);
}

function tokenBalanceKeys(balances: RpcSolanaBalances['preTokenBalances']): string[] {
  return (balances ?? [])
    .map(({ accountIndex, mint, uiTokenAmount }) => `${String(accountIndex)}:${mint}:${uiTokenAmount.amount}`)
    .sort();
}

/** Converts a `getTransaction` result, throwing when the node left out data a sweep is read from. */
export function toSolanaTransaction(tx: RpcSolanaTransaction): SolanaTransaction {
  const { meta } = tx;
  if (meta === null) throw new Error('Solana transaction has no metadata');
  const { innerInstructions } = meta;
  if (innerInstructions === undefined || innerInstructions === null) {
    throw new Error('Solana transaction has no inner instruction record');
  }

  return {
    accountKeys: [
      ...tx.transaction.message.accountKeys,
      ...(meta.loadedAddresses?.writable ?? []),
      ...(meta.loadedAddresses?.readonly ?? []),
    ],
    failed: meta.err !== null,
    instructions: tx.transaction.message.instructions.map(toInstruction),
    innerInstructions: innerInstructions.map((group) => ({
      index: group.index,
      instructions: group.instructions.map(toInnerInstruction),
    })),
    preBalances: meta.preBalances.map(BigInt),
    postBalances: meta.postBalances.map(BigInt),
    preTokenBalances: (meta.preTokenBalances ?? []).map(toTokenBalance),
    postTokenBalances: (meta.postTokenBalances ?? []).map(toTokenBalance),
  };
}

function toInstruction(ix: RpcSolanaInstruction): SolanaInstruction {
  return {
    programIdIndex: ix.programIdIndex,
    accounts: ix.accounts,
    data: ix.data.length <= MAX_DECODED_DATA_CHARS ? base58.decode(ix.data) : null,
  };
}

function toInnerInstruction(ix: RpcSolanaInnerInstruction): SolanaInnerInstruction {
  return { ...toInstruction(ix), stackHeight: ix.stackHeight ?? null };
}

function toTokenBalance(balance: RpcSolanaTokenBalance): SolanaTokenBalance {
  return { accountIndex: balance.accountIndex, amount: BigInt(balance.uiTokenAmount.amount) };
}
