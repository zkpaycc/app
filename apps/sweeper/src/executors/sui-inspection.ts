import type { StructuredLogger } from '@app/domain';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance } from '../sweep-store.js';
import { inspectEach, type Finding, type Inspection } from './inspection.js';
import type { SuiChain } from './sui-chain.js';
import { coinTypeOf } from './sui-package.js';
import { buildSweep, type SweepTerms } from './sui-transaction.js';

/** One transaction can take no more than about 510 coin objects. */
const MOST_COINS = 500;
const TRIAL_COMPUTE_UNITS = 50_000n;
const TRIAL_STORAGE_COST = 50_000_000n;

export interface SuiSweep {
  readonly balance: DueBalance;
  readonly transaction: Uint8Array;
  readonly feeCap: bigint;
}

interface Context {
  readonly network: string;
  readonly chain: SuiChain;
  readonly economics: SweepEconomics;
  readonly logger: StructuredLogger;
  readonly terms: SweepTerms;
}

export function inspect(
  balances: readonly DueBalance[],
  context: Context,
): Promise<Inspection<SuiSweep>> {
  return inspectEach(balances, (balance) => tryOut(balance, context));
}

/** Far more than any sweep costs, so that a simulation never fails for lack of gas. */
export function trialBudgetAt(gasPrice: bigint): bigint {
  return TRIAL_COMPUTE_UNITS * gasPrice + TRIAL_STORAGE_COST;
}

async function tryOut(
  balance: DueBalance,
  { network, chain, economics, logger, terms }: Context,
): Promise<Finding<SuiSweep>> {
  const { digest, asset, threshold, depositAddress } = balance;
  const coins = await chain.listCoins(depositAddress, coinTypeOf(asset), MOST_COINS);
  const buildWith = (budget: bigint): Promise<Uint8Array> =>
    buildSweep(balance, coins, budget, terms);
  const outcome = await chain.simulate(await buildWith(trialBudgetAt(terms.gasPrice)));
  if ('refusal' in outcome) {
    logger.warn('sweep_simulation_refused', {
      network,
      digest: digest.toString('hex'),
      asset,
      reason: outcome.refusal,
    });
    return 'later';
  }
  const { error, gasUsed, rebate, merchantAmount, feeAmount } = outcome;
  if (error !== null) return { ...balance, reason: `The sweep would fail: ${error}` };

  const amount = merchantAmount + feeAmount;
  const cost = gasUsed > rebate ? gasUsed - rebate : 0n;
  if (amount < threshold || !(await economics.coversCost(asset, amount, cost))) return 'later';
  if (feeAmount === 0n) logger.warn('treasury_gets_no_fee', { network, asset });
  const feeCap = (gasUsed * 6n) / 5n;
  return { balance, feeCap, transaction: await buildWith(feeCap) };
}
