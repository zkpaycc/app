import { resultOf } from '@app/chain';
import { encodeFunctionData, erc20Abi, numberToHex, zeroAddress, type Address } from 'viem';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance } from '../sweep-store.js';
import { MOST_GAS, type SweepItem } from './evm-batch.js';
import type { EvmChain, Question } from './evm-chain.js';
import { encodeRefusedBatch, encodeSweep, toSweepCall, type SweepCall } from './evm-factory.js';
import {
  inspectEach,
  type Finding,
  type Inspection,
  type InspectionContext,
} from './inspection.js';

interface Sender {
  readonly chain: EvmChain;
  readonly factory: Address;
  readonly wallet: Address;
}

interface Context extends InspectionContext, Sender {
  readonly economics: SweepEconomics;
  readonly gasPrice: bigint;
}

export function inspect(
  balances: readonly DueBalance[],
  context: Context,
): Promise<Inspection<SweepItem>> {
  return inspectEach(balances, context, (balance) => inspectOne(balance, context));
}

/** What the factory uses itself. A sweep that goes alone needs nothing but its own limit. */
export async function estimateOverhead(
  batch: readonly SweepItem[],
  { chain, factory, wallet }: Sender,
): Promise<bigint> {
  if (batch.length === 1) return 0n;
  const data = encodeRefusedBatch(batch.map(({ call }) => call));
  const { overhead } = await chain.ask('simulation', {
    overhead: estimateGas({ from: wallet, to: factory, data }),
  });
  return BigInt(resultOf(overhead));
}

async function inspectOne(balance: DueBalance, context: Context): Promise<Finding<SweepItem>> {
  const { chain, economics, gasPrice } = context;
  const { asset, threshold, attempts } = balance;
  const call = toSweepCall(balance);
  const isRetry = attempts > 0;
  const answers = await chain.ask('simulation', {
    amount: readAmount(balance, call),
    sweep: estimateSweep(call, context),
    ...(isRetry && { payout: estimatePayout(balance, call) }),
    ...(isRetry && paysInCoin(call) && { code: readCode(call.destination) }),
  });
  const amount = BigInt(resultOf(answers.amount));
  if (amount < threshold) return 'later';

  const { payout, sweep, code } = answers;
  if (payout?.ok === false) {
    return { ...balance, reason: `The payout would be refused: ${payout.error.message}` };
  }
  if (!sweep.ok) return { ...balance, reason: sweep.error.message };
  const runsCode = code !== undefined && resultOf(code) !== '0x';
  const needed = BigInt(sweep.result) + BigInt(runsCode && payout ? payout.result : 0);
  if (needed > MOST_GAS) {
    return { ...balance, reason: 'The sweep needs more gas than a transaction may use' };
  }
  if (!(await economics.coversCost(asset, amount, needed * gasPrice))) return 'later';
  return { balance, call: { ...call, gasLimit: (needed * 5n) / 4n } };
}

/** Only a payout in the coin of the chain runs code of its destination. */
function paysInCoin({ assets: [asset] }: SweepCall): boolean {
  return asset === zeroAddress;
}

function readCode(contract: Address): Question {
  return { method: 'eth_getCode', params: [contract, 'latest'], mayBeEmpty: true };
}

function readAmount({ depositAddress }: DueBalance, call: SweepCall): Question {
  if (paysInCoin(call)) return { method: 'eth_getBalance', params: [depositAddress, 'latest'] };
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [depositAddress as Address],
  });
  return { method: 'eth_call', params: [{ to: call.assets[0], data }, 'latest'] };
}

function estimateSweep(call: SweepCall, { wallet, factory }: Sender): Question {
  return estimateGas({ from: wallet, to: factory, data: encodeSweep(call) });
}

/**
 * A sweep works also when its payout is refused. So its estimate shows neither that, nor the gas that
 * a destination wants to have.
 */
function estimatePayout(
  { depositAddress: from, threshold: amount }: DueBalance,
  call: SweepCall,
): Question {
  const {
    destination,
    assets: [asset],
  } = call;
  const payout = paysInCoin(call)
    ? { from, to: destination, value: numberToHex(amount) }
    : {
        from,
        to: asset,
        data: encodeFunctionData({
          abi: erc20Abi,
          functionName: 'transfer',
          args: [destination, amount],
        }),
      };
  return estimateGas(payout);
}

function estimateGas(transaction: Readonly<Record<string, string>>): Question {
  return { method: 'eth_estimateGas', params: [transaction] };
}
