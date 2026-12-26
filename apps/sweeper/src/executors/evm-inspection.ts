import {
  isContractFailure,
  type JsonRpcBatchCall,
  type JsonRpcBatchItemResult,
  type RpcErrorObject,
} from '@app/chain';
import { encodeFunctionData, erc20Abi, numberToHex, zeroAddress, type Address, type Hex } from 'viem';
import type { SweepEconomics } from '../economics.js';
import type { DueBalance } from '../sweep-store.js';
import { MOST_GAS, usedGasOf, type SweepItem } from './evm-batch.js';
import type { EvmChain } from './evm-chain.js';
import { encodeSweep, toSweepCall } from './evm-factory.js';
import { inspectEach, type Finding, type Inspection } from './inspection.js';

interface Context {
  readonly chain: EvmChain;
  readonly economics: SweepEconomics;
  readonly factory: Address;
  readonly wallet: Address;
  readonly gasPrice: bigint;
}

type Answer = JsonRpcBatchItemResult<Hex>;

interface Answers {
  readonly amount: Answer | undefined;
  readonly estimate: Answer | undefined;
  readonly payout: Answer | undefined;
}

export async function inspect(
  balances: readonly DueBalance[],
  context: Context,
): Promise<Inspection<SweepItem>> {
  const { chain } = context;
  const failedBefore = balances.filter(({ attempts }) => attempts > 0);
  const [amounts, estimates, payouts, contracts] = await Promise.all([
    askAbout(balances, chain, readAmount),
    askAbout(balances, chain, (balance) => estimateSweep(balance, context)),
    askAbout(failedBefore, chain, tryPayout),
    listCalledContracts(balances, chain),
  ]);
  return inspectEach(balances, (balance) => {
    const answers = {
      amount: amounts.get(balance),
      estimate: estimates.get(balance),
      payout: payouts.get(balance),
    };
    return inspectOne(balance, answers, contracts, context);
  });
}

async function inspectOne(
  balance: DueBalance,
  { amount, estimate, payout }: Answers,
  contracts: ReadonlySet<Address>,
  { economics, gasPrice }: Context,
): Promise<Finding<SweepItem>> {
  const { asset, threshold } = balance;
  if (!amount?.ok || !estimate || BigInt(amount.result) < threshold) return 'later';
  const refusal = contractFailureIn(payout);
  if (refusal !== null) {
    return { ...balance, reason: `The payout would be refused: ${refusal.message ?? ''}` };
  }
  const failure = contractFailureIn(estimate);
  if (failure !== null) return { ...balance, reason: failure.message ?? 'The sweep would fail' };
  if (!estimate.ok) return 'later';

  const gasAlone = BigInt(estimate.result);
  if (gasAlone > MOST_GAS) {
    return { ...balance, reason: 'The sweep needs more gas than a transaction may use' };
  }
  const cost = usedGasOf(gasAlone) * gasPrice;
  if (!(await economics.coversCost(asset, BigInt(amount.result), cost))) return 'later';
  const call = toSweepCall(balance);
  return { balance, call, gasAlone, runsCode: contracts.has(call.destination) };
}

function contractFailureIn(answer: Answer | undefined): RpcErrorObject | null {
  return answer?.ok === false && isContractFailure(answer.error) ? answer.error : null;
}

async function askAbout(
  balances: readonly DueBalance[],
  chain: EvmChain,
  toCall: (balance: DueBalance) => JsonRpcBatchCall,
): Promise<ReadonlyMap<DueBalance, Answer | undefined>> {
  const answers = await chain.callEach(balances.map(toCall));
  return new Map(balances.map((balance, index) => [balance, answers[index]]));
}

function estimateSweep(balance: DueBalance, { wallet, factory }: Context): JsonRpcBatchCall {
  const data = encodeSweep([toSweepCall(balance)]);
  return { method: 'eth_estimateGas', params: [{ from: wallet, to: factory, data }] };
}

function readAmount(balance: DueBalance): JsonRpcBatchCall {
  const { depositAddress } = balance;
  const [asset] = toSweepCall(balance).assets;
  if (asset === zeroAddress) {
    return { method: 'eth_getBalance', params: [depositAddress, 'latest'] };
  }
  const data = encodeFunctionData({
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [depositAddress as Address],
  });
  return { method: 'eth_call', params: [{ to: asset, data }, 'latest'] };
}

/** A sweep costs gas even when its payout is refused. The payout alone shows that for free. */
function tryPayout(balance: DueBalance): JsonRpcBatchCall {
  const { depositAddress: from, threshold: amount } = balance;
  const {
    destination,
    assets: [asset],
  } = toSweepCall(balance);
  const payout =
    asset === zeroAddress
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
  return { method: 'eth_call', params: [payout, 'latest'] };
}

/** Only a payout in the coin of the chain runs code of its destination. */
async function listCalledContracts(
  balances: readonly DueBalance[],
  chain: EvmChain,
): Promise<ReadonlySet<Address>> {
  const paidInCoin = balances.map(toSweepCall).filter(({ assets }) => assets[0] === zeroAddress);
  const destinations = [...new Set(paidInCoin.map(({ destination }) => destination))];
  const codes = await chain.callEach(
    destinations.map((destination) => ({ method: 'eth_getCode', params: [destination, 'latest'] })),
  );
  return new Set(
    destinations.filter((_, index) => {
      const code = codes[index];
      return !code?.ok || code.result !== '0x';
    }),
  );
}
