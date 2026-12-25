import type { StructuredLogger } from '@app/domain';
import { address, type Address, type BlockhashLifetimeConstraint } from '@solana/kit';
import { parseSolanaLogLines } from '@zkpay/sdk/solana';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance } from '../sweep-store.js';
import { inspectEach, type Finding, type Inspection } from './inspection.js';
import type { SolanaChain } from './solana-chain.js';
import {
  MOST_COMPUTE_UNITS,
  budgetFor,
  priorityFeeOf,
  type ComputeBudget,
} from './solana-fees.js';
import { findMintProblem, type SolanaAccount } from './solana-mint.js';
import {
  compileSweep,
  mintOf,
  sweepCoin,
  sweepToken,
  type SweepCall,
  type SweepParties,
  type SweepTransaction,
} from './solana-transaction.js';

const TRIAL_BUDGET: ComputeBudget = { units: MOST_COMPUTE_UNITS, price: 0n };

export interface SolanaSweep {
  readonly balance: DueBalance;
  readonly transaction: SweepTransaction;
  /** In lamports, with the rent of the account that it opens. */
  readonly feeCap: bigint;
}

interface Context {
  readonly network: string;
  readonly chain: SolanaChain;
  readonly economics: SweepEconomics;
  readonly logger: StructuredLogger;
  readonly parties: SweepParties;
  readonly lifetime: BlockhashLifetimeConstraint;
}

export async function inspect(
  balances: readonly DueBalance[],
  context: Context,
): Promise<Inspection<SolanaSweep>> {
  const mints = balances.map(mintOf).filter((mint) => mint !== null);
  const accounts = await context.chain.readAccounts([...new Set(mints)]);
  return inspectEach(balances, (balance) => inspectOne(balance, accounts, context));
}

async function inspectOne(
  balance: DueBalance,
  mints: ReadonlyMap<Address, SolanaAccount>,
  context: Context,
): Promise<Finding<SolanaSweep>> {
  const mint = mintOf(balance);
  if (mint === null) return tryOut(sweepCoin(balance, context.parties), balance, context);
  const account = mints.get(mint);
  if (account === undefined) return { ...balance, reason: 'The mint does not exist' };
  const problem = findMintProblem(account);
  if (problem !== null) return { ...balance, reason: problem };
  const token = { mint, tokenProgram: address(account.owner) };
  return tryOut(sweepToken(balance, context.parties, token), balance, context);
}

async function tryOut(
  call: SweepCall,
  balance: DueBalance,
  { network, chain, economics, logger, parties: { wallet }, lifetime }: Context,
): Promise<Finding<SolanaSweep>> {
  const { asset, threshold, lastError } = balance;
  const simulation = await chain.simulate(
    compileSweep(call, { wallet, lifetime, budget: TRIAL_BUDGET }),
  );
  if (simulation.err !== null) {
    return isProgramFailure(simulation.err)
      ? { ...balance, reason: `The sweep would fail: ${JSON.stringify(simulation.err)}` }
      : 'later';
  }
  const { logs, units, feeLamports, lamportChanges } = simulation;
  const [record] = parseSolanaLogLines(logs);
  if (record === undefined) return 'later';
  if (record.kind === 'deferred') {
    return { ...balance, reason: `The program holds the money back: ${record.reason}` };
  }

  const budget = budgetFor(units, lastError);
  const rent = call.opens === null ? 0n : (lamportChanges.get(call.opens) ?? 0n);
  const feeCap = feeLamports + rent + priorityFeeOf(budget);
  const amount = record.merchantAmount + record.fee;
  if (amount < threshold || !(await economics.coversCost(asset, amount, feeCap))) return 'later';
  if (record.feeTo === 'destination') logger.warn('treasury_gets_no_fee', { network, asset });
  return { balance, feeCap, transaction: compileSweep(call, { wallet, lifetime, budget }) };
}

/** Any other error is about our wallet or the node. */
function isProgramFailure(err: string | object): boolean {
  return typeof err === 'object' && 'InstructionError' in err;
}
