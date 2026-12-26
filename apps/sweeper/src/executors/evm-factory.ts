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
import type { BalanceKey, SweepFailure } from '../sweep-store.js';

const ERC20 = '/erc20:';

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

export function encodeSweep(calls: readonly SweepCall[]): Hex {
  const [only] = calls;
  if (only !== undefined && calls.length === 1) {
    return encodeFunctionData({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      functionName: 'sweep',
      args: [only.destination, only.digest, only.assets],
    });
  }
  return encodeFunctionData({
    abi: ZKPAY_DEPOSIT_FACTORY_ABI,
    functionName: 'sweepMany',
    args: [calls],
  });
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
    if (eventName === 'PayoutDeferred') {
      reasons.set(keyOf(address, args.asset), 'The destination refused the payout');
    } else if (isAddressEqual(address, transaction.factory)) {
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

function decodeAssets(data: Hex): readonly (Address | undefined)[] {
  const { functionName, args } = decodeFunctionData({ abi: ZKPAY_DEPOSIT_FACTORY_ABI, data });
  if (functionName === 'sweepMany') return args[0].map(({ assets }) => assets[0]);
  return functionName === 'sweep' ? [args[2][0]] : [];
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
