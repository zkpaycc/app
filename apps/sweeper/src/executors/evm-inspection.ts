import { resultOf } from '@app/chain';
import { encodeFunctionData, erc20Abi, numberToHex, zeroAddress, type Address } from 'viem';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance } from '../sweep-store.js';
import { MOST_GAS, usedGasOf, type SweepItem } from './evm-batch.js';
import type { EvmChain, Question } from './evm-chain.js';
import { encodeSweep, toSweepCall, type SweepCall } from './evm-factory.js';
import {
  inspectEach,
  type Finding,
  type Inspection,
  type InspectionContext,
} from './inspection.js';

interface Context extends InspectionContext {
  readonly chain: EvmChain;
  readonly economics: SweepEconomics;
  readonly factory: Address;
  readonly wallet: Address;
  readonly gasPrice: bigint;
}

export function inspect(
  balances: readonly DueBalance[],
  context: Context,
): Promise<Inspection<SweepItem>> {
  return inspectEach(balances, context, (balance) => inspectOne(balance, context));
}

async function inspectOne(balance: DueBalance, context: Context): Promise<Finding<SweepItem>> {
  const { chain, economics, gasPrice } = context;
  const { asset, threshold, attempts } = balance;
  const call = toSweepCall(balance);
  const answers = await chain.ask('simulation', {
    amount: readAmount(balance, call),
    estimate: estimateSweep(call, context),
    ...(attempts > 0 && { payout: tryPayout(balance, call) }),
    ...(paysInCoin(call) && { code: readCode(call.destination) }),
  });
  const amount = BigInt(resultOf(answers.amount));
  if (amount < threshold) return 'later';

  const { payout, estimate, code } = answers;
  if (payout?.ok === false) {
    return { ...balance, reason: `The payout would be refused: ${payout.error.message}` };
  }
  if (!estimate.ok) return { ...balance, reason: estimate.error.message };
  const gasAlone = BigInt(estimate.result);
  if (gasAlone > MOST_GAS) {
    return { ...balance, reason: 'The sweep needs more gas than a transaction may use' };
  }
  if (!(await economics.coversCost(asset, amount, usedGasOf(gasAlone) * gasPrice))) return 'later';
  return { balance, call, gasAlone, runsCode: code !== undefined && resultOf(code) !== '0x' };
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

function estimateSweep(call: SweepCall, { wallet, factory }: Context): Question {
  const data = encodeSweep([call]);
  return { method: 'eth_estimateGas', params: [{ from: wallet, to: factory, data }] };
}

/** A sweep costs gas even when its payout is refused. The payout alone shows that for free. */
function tryPayout(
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
  return { method: 'eth_call', params: [payout, 'latest'], mayBeEmpty: true };
}
