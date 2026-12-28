import { cleanForeignText } from '@app/domain';
import { ZKPAY_DEPOSIT_FACTORY_ABI } from '@zkpay/sdk/evm/sweep';
import {
  decodeErrorResult,
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  parseEventLogs,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type RpcLog,
} from 'viem';
import type { ItemFailure as SweepFailure, ItemKey as BalanceKey } from '../../core/adapter.js';

const ERC20 = '/erc20:';

/** EIP-7825 allows no transaction to use more. */
export const MOST_GAS = 16_777_216n;
/** Blocks take a transaction of this size soon, also when they are busy. */
export const GAS_PER_BATCH = 10_000_000n;

/** viem leaves the arguments out when an error has none, which its own type does not say. */
interface DecodedError {
  readonly errorName: string;
  readonly args?: readonly unknown[] | undefined;
}

export interface SweepCall {
  readonly destination: Address;
  readonly digest: Hex;
  readonly assets: readonly [Address];
}

export interface BatchedSweepCall extends SweepCall {
  readonly gasLimit: bigint;
}

export function toSweepCall({
  digest,
  asset,
  destination,
}: BalanceKey & { readonly destination: Buffer }): SweepCall {
  return {
    destination: getAddress(toHex(destination)),
    digest: toHex(digest),
    assets: [assetAddressOf(asset)],
  };
}

export function encodeSweep({ destination, digest, assets }: SweepCall): Hex {
  return encodeFunctionData({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    functionName: 'sweep',
    args: [destination, digest, assets],
  });
}

export function encodeBatch(calls: readonly BatchedSweepCall[]): Hex {
  const [only] = calls;
  if (only !== undefined && calls.length === 1) return encodeSweep(only);
  return encodeFunctionData({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    functionName: 'sweepMany',
    args: [calls],
  });
}

/** The factory refuses each of these sweeps at once. So it costs what the factory itself uses. */
export function encodeRefusedBatch(calls: readonly BatchedSweepCall[]): Hex {
  return encodeBatch(calls.map((call) => ({ ...call, destination: zeroAddress })));
}

/** A call passes on at most 63/64 of the gas that is left, and gives no error when it is asked for more. */
export function gasLimitOf(calls: readonly BatchedSweepCall[], overhead: bigint): bigint {
  const sum = calls.reduce((total, { gasLimit }) => total + gasLimit, 0n);
  const limit = ((sum + overhead) * 64n) / 63n;
  return limit < MOST_GAS ? limit : MOST_GAS;
}

/** A contract of a merchant can write the same logs as ours, so it counts who wrote them. */
export function listFailures(
  logs: readonly RpcLog[],
  transaction: { readonly factory: Address; readonly data: Hex },
  balances: readonly (BalanceKey & { readonly depositAddress: string })[],
): SweepFailure[] {
  const assets = decodeAssets(transaction.data);
  const reasons = new Map<string, string>();
  const events = parseEventLogs({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    logs: [...logs],
    eventName: ['SweepFailed', 'PayoutDeferred'],
  });
  for (const { address, eventName, args } of events) {
    if (!isAddressEqual(address, transaction.factory)) continue;
    if (eventName === 'PayoutDeferred') {
      reasons.set(keyOf(args.deposit, args.asset), 'The destination refused the payout');
    } else {
      reasons.set(keyOf(args.deposit, assets[Number(args.index)]), explain(args.reason));
    }
  }
  return balances.flatMap(({ digest, asset, depositAddress }) => {
    const reason = reasons.get(keyOf(depositAddress, assetAddressOf(asset)));
    return reason === undefined ? [] : [{ digest, asset, reason }];
  });
}

/** The zero address stands for the coin of the chain. */
function assetAddressOf(asset: string): Address {
  const start = asset.indexOf(ERC20);
  return start === -1 ? zeroAddress : getAddress(asset.slice(start + ERC20.length));
}

/** None for a transaction that was made for an older contract, which had other functions. */
function decodeAssets(data: Hex): readonly (Address | undefined)[] {
  try {
    const { functionName, args } = decodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data });
    if (functionName === 'sweepMany') return args[0].map(({ assets }) => assets[0]);
    return functionName === 'sweep' ? [args[2][0]] : [];
  } catch {
    return [];
  }
}

function keyOf(deposit: string, asset: Address | undefined): string {
  return `${deposit}:${asset ?? ''}`.toLowerCase();
}

function explain(reason: Hex): string {
  try {
    const error: DecodedError = decodeErrorResult({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data: reason });
    return cleanForeignText([error.errorName, ...(error.args ?? [])].join(': '));
  } catch {
    return 'The sweep failed without a reason';
  }
}
