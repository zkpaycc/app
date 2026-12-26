import { base58 } from '@scure/base';
import type { SolanaBalances, SolanaOwnedTokenBalance } from './solana-balances.js';
import type {
  SolanaInnerInstruction,
  SolanaInstruction,
  SolanaTransaction,
} from './solana-sweeps.js';

interface RpcSolanaTokenBalance {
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

export interface RpcSolanaMeta {
  readonly err: unknown;
  readonly preBalances: readonly number[];
  readonly postBalances: readonly number[];
  readonly preTokenBalances?: readonly RpcSolanaTokenBalance[] | null;
  readonly postTokenBalances?: readonly RpcSolanaTokenBalance[] | null;
}

interface RpcSolanaFullMeta extends RpcSolanaMeta {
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

/** The fields read from `getBlock` with all details and `encoding: 'json'`. */
export interface RpcSolanaTransaction {
  readonly transaction: {
    readonly signatures: readonly string[];
    readonly message: {
      readonly accountKeys: readonly string[];
      readonly instructions: readonly RpcSolanaInstruction[];
    };
  };
  readonly meta: RpcSolanaFullMeta | null;
}

/** Converts a transaction of a full block, throwing when the node left out data a sweep is read from. */
export function toSolanaTransaction(tx: RpcSolanaTransaction): SolanaTransaction {
  const meta = metaOf(tx);
  const { innerInstructions } = meta;
  if (innerInstructions === undefined || innerInstructions === null) {
    throw new Error('Solana transaction has no inner instruction record');
  }

  return {
    ...toSolanaBalances(accountKeysOf(tx), meta),
    failed: meta.err !== null,
    instructions: tx.transaction.message.instructions.map(toInstruction),
    innerInstructions: innerInstructions.map((group) => ({
      index: group.index,
      instructions: group.instructions.map(toInnerInstruction),
    })),
  };
}

export function accountKeysOf({ transaction, meta }: RpcSolanaTransaction): readonly string[] {
  const { writable = [], readonly = [] } = meta?.loadedAddresses ?? {};
  return [...transaction.message.accountKeys, ...writable, ...readonly];
}

export function metaOf<Meta>({ meta }: { readonly meta: Meta | null }): Meta {
  if (meta === null) throw new Error('Solana transaction has no metadata');
  return meta;
}

export function toSolanaBalances(
  accountKeys: readonly string[],
  { preBalances, postBalances, preTokenBalances, postTokenBalances }: RpcSolanaMeta,
): SolanaBalances<SolanaOwnedTokenBalance> {
  if (!preTokenBalances || !postTokenBalances) {
    throw new Error('Solana transaction has no token balance record');
  }
  return {
    accountKeys,
    preBalances: preBalances.map(BigInt),
    postBalances: postBalances.map(BigInt),
    preTokenBalances: preTokenBalances.map(toTokenBalance),
    postTokenBalances: postTokenBalances.map(toTokenBalance),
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

function toTokenBalance(balance: RpcSolanaTokenBalance): SolanaOwnedTokenBalance {
  const { accountIndex, mint, owner, programId, uiTokenAmount } = balance;
  return { accountIndex, mint, owner, program: programId, amount: BigInt(uiTokenAmount.amount) };
}
