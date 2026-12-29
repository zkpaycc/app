import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  TOKEN_PROGRAM_ID,
  decodeSolanaPubkeyRaw,
  deriveSolanaAta,
  deriveSolanaDepositPda,
} from '@zkpay/sdk/solana';
import {
  accountAt,
  lamportsByAccount,
  tokensByAccount,
  type SolanaBalances,
} from './solana-balances.js';
import type { SolanaHolding } from './solana-account.js';

const SWEEP_NATIVE = 0;
const SWEEP_TOKEN = 1;
const PAY_NATIVE = 2;
const PAY_TOKEN = 3;
const DIGEST_LENGTH = 32;
const SWEEP_DATA_LENGTH = 1 + DIGEST_LENGTH;
const PAY_DATA_LENGTH = 1 + DIGEST_LENGTH + 8;

const SYSTEM_TRANSFER = 2;
const SYSTEM_TRANSFER_LENGTH = 12;
const TOKEN_TRANSFER_CHECKED = 12;

const SMALLEST_SWEPT_BALANCE = 2n;

export interface SolanaInstruction {
  readonly programIdIndex: number;
  readonly accounts: readonly number[];
  readonly data: Uint8Array | null;
}

export interface SolanaInnerInstruction extends SolanaInstruction {
  readonly stackHeight: number | null;
}

export interface SolanaTransaction extends SolanaBalances {
  readonly failed: boolean;
  readonly instructions: readonly SolanaInstruction[];
  readonly innerInstructions: readonly {
    readonly index: number;
    readonly instructions: readonly SolanaInnerInstruction[];
  }[];
}

export type SolanaSweep =
  | (SolanaHolding & {
      readonly kind: 'swept';
      readonly merchantAmount: bigint;
      readonly feeAmount: bigint;
    })
  | (SolanaHolding & { readonly kind: 'deferred'; readonly amountHeld: bigint });

interface Call {
  readonly programId: string;
  readonly accounts: readonly string[];
  readonly data: Uint8Array | null;
  readonly depth: number;
}

interface Transfer {
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
}

type Deferral = Extract<SolanaSweep, { readonly kind: 'deferred' }>;

interface SweepTarget {
  readonly holding: SolanaHolding;
  readonly sourceAccount: string;
  readonly expectedAmount?: bigint;
}

export function readSolanaSweeps(
  tx: SolanaTransaction,
  programIds: ReadonlySet<string>,
): SolanaSweep[] {
  if (tx.failed) return [];

  const calls = listCalls(tx);
  const leastHeld = {
    lamports: lamportsByAccount(tx.accountKeys, tx.preBalances),
    tokens: tokensByAccount(tx.accountKeys, tx.preTokenBalances),
  };
  const finalBalances = {
    lamports: lamportsByAccount(tx.accountKeys, tx.postBalances),
    tokens: tokensByAccount(tx.accountKeys, tx.postTokenBalances),
  };
  const sweeps: SolanaSweep[] = [];
  const deferrals = new Map<string, Deferral>();

  for (const [index, call] of calls.entries()) {
    const paid = readSystemTransfer(call);
    if (paid !== null) {
      leastHeld.lamports.set(paid.to, (leastHeld.lamports.get(paid.to) ?? 0n) + paid.amount);
    }

    const target = programIds.has(call.programId) ? readSweepTarget(call) : null;
    if (target === null) continue;

    const { holding } = target;
    const asset = holding.token === null ? 'lamports' : 'tokens';
    const children = directChildren(calls, index);
    const [toMerchant, toTreasury] = transfersOut(target, children);

    if (toMerchant !== undefined) {
      const feeAmount = toTreasury?.amount ?? 0n;
      if (
        target.expectedAmount !== undefined &&
        toMerchant.amount + feeAmount !== target.expectedAmount
      ) {
        throw new Error(
          `Solana direct payment for ${holding.deposit} moved ${String(toMerchant.amount + feeAmount)}, expected ${String(target.expectedAmount)}`,
        );
      }
      sweeps.push({
        ...holding,
        kind: 'swept',
        merchantAmount: toMerchant.amount,
        feeAmount,
      });
      if (target.expectedAmount === undefined) {
        leastHeld[asset].set(holding.account, 0n);
        deferrals.delete(holding.account);
      }
      continue;
    }

    if (target.expectedAmount !== undefined) continue;
    const amountHeld = finalBalances[asset].get(holding.account) ?? 0n;
    const foundFunds =
      (leastHeld[asset].get(holding.account) ?? 0n) >= SMALLEST_SWEPT_BALANCE ||
      preparedMerchantAccount(children);
    if (foundFunds && amountHeld >= SMALLEST_SWEPT_BALANCE) {
      deferrals.set(holding.account, { ...holding, kind: 'deferred', amountHeld });
    }
  }

  return [...sweeps, ...deferrals.values()];
}

function listCalls(tx: SolanaTransaction): Call[] {
  const toCall = (ix: SolanaInstruction, depth: number): Call => ({
    programId: accountAt(tx.accountKeys, ix.programIdIndex),
    accounts: ix.accounts.map((index) => accountAt(tx.accountKeys, index)),
    data: ix.data,
    depth,
  });
  const innerByIndex = new Map(tx.innerInstructions.map((g) => [g.index, g.instructions]));

  return tx.instructions.flatMap((ix, index) => [
    toCall(ix, 1),
    ...(innerByIndex.get(index) ?? []).map((inner) => {
      if (inner.stackHeight === null) {
        throw new Error('Solana inner instruction has no stack height');
      }
      return toCall(inner, inner.stackHeight);
    }),
  ]);
}

function directChildren(calls: readonly Call[], parentIndex: number): Call[] {
  const parentDepth = calls[parentIndex]?.depth ?? 0;
  const following = calls.slice(parentIndex + 1);
  const end = following.findIndex((call) => call.depth <= parentDepth);
  return following
    .slice(0, end === -1 ? undefined : end)
    .filter((call) => call.depth === parentDepth + 1);
}

/** Reads the token account from the instruction, because the log of the program leaves it out. */
function readSweepTarget(call: Call): SweepTarget | null {
  const { data } = call;
  if (data === null) return null;
  const disc = data[0];
  if (data.length === SWEEP_DATA_LENGTH) {
    const digest = data.subarray(1);
    if (disc === SWEEP_NATIVE) {
      const [deposit, destination] = call.accounts;
      if (!isDepositOf(call.programId, deposit, destination, digest)) return null;
      return { holding: { deposit, account: deposit, token: null }, sourceAccount: deposit };
    }
    if (disc === SWEEP_TOKEN) {
      const [, deposit, account, mint, destination, , , program] = call.accounts;
      if (account === undefined || mint === undefined || program === undefined) {
        throw new Error('Solana token sweep does not list all of its accounts');
      }
      if (!isDepositOf(call.programId, deposit, destination, digest)) return null;
      return {
        holding: { deposit, account, token: { mint, program } },
        sourceAccount: account,
      };
    }
    return null;
  }
  if (data.length === PAY_DATA_LENGTH) {
    const digest = data.subarray(1, 1 + DIGEST_LENGTH);
    const expectedAmount = dataView(data).getBigUint64(1 + DIGEST_LENGTH, true);
    if (disc === PAY_NATIVE) {
      const [payer, deposit, destination] = call.accounts;
      if (payer === undefined || !isDepositOf(call.programId, deposit, destination, digest)) {
        return null;
      }
      return {
        holding: { deposit, account: deposit, token: null },
        sourceAccount: payer,
        expectedAmount,
      };
    }
    if (disc === PAY_TOKEN) {
      const [, deposit, payerTokenAccount, mint, destination, , , program] = call.accounts;
      if (payerTokenAccount === undefined || mint === undefined || program === undefined) {
        throw new Error('Solana token payment does not list all of its accounts');
      }
      if (!isDepositOf(call.programId, deposit, destination, digest)) return null;
      const depositAta = deriveSolanaAta(
        decodeSolanaPubkeyRaw(deposit),
        decodeSolanaPubkeyRaw(program),
        decodeSolanaPubkeyRaw(mint),
      ).address;
      return {
        holding: { deposit, account: depositAta, token: { mint, program } },
        sourceAccount: payerTokenAccount,
        expectedAmount,
      };
    }
  }
  return null;
}

function isDepositOf(
  programId: string,
  deposit: string | undefined,
  destination: string | undefined,
  digest: Uint8Array,
): deposit is string {
  if (deposit === undefined || destination === undefined) return false;
  const derived = deriveSolanaDepositPda(
    decodeSolanaPubkeyRaw(programId),
    decodeSolanaPubkeyRaw(destination),
    digest,
  );
  return derived.address === deposit;
}

function transfersOut({ holding, sourceAccount }: SweepTarget, children: readonly Call[]): Transfer[] {
  const readTransfer = holding.token === null ? readSystemTransfer : readTokenTransfer;
  const transfers = children.map(readTransfer).filter((transfer) => transfer !== null);
  if (transfers.some(({ from }) => from !== sourceAccount)) {
    throw new Error(`Solana sweep of ${holding.account} moved funds out of another account`);
  }
  return transfers;
}

function readSystemTransfer(call: Call): Transfer | null {
  if (call.programId !== SYSTEM_PROGRAM_ID || call.data?.length !== SYSTEM_TRANSFER_LENGTH) {
    return null;
  }
  const data = dataView(call.data);
  const [from, to] = call.accounts;
  if (data.getUint32(0, true) !== SYSTEM_TRANSFER || from === undefined || to === undefined) {
    return null;
  }
  return { from, to, amount: data.getBigUint64(4, true) };
}

function readTokenTransfer(call: Call): Transfer | null {
  if (call.programId !== TOKEN_PROGRAM_ID && call.programId !== TOKEN_2022_PROGRAM_ID) return null;
  const [from, , to] = call.accounts;
  if (call.data?.[0] !== TOKEN_TRANSFER_CHECKED || from === undefined || to === undefined) {
    return null;
  }
  return { from, to, amount: dataView(call.data).getBigUint64(1, true) };
}

/** The program creates the merchant's token account only once it has found tokens to move. */
function preparedMerchantAccount(children: readonly Call[]): boolean {
  return children.some((call) => call.programId === ASSOCIATED_TOKEN_PROGRAM_ID);
}

function dataView(data: Uint8Array): DataView {
  return new DataView(data.buffer, data.byteOffset, data.byteLength);
}
