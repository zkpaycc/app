import { EIP7708_SYSTEM_ADDRESS } from '@zkpay/sdk/evm';
import { decodeEventLog, parseAbi, toEventSelector, type Hex } from 'viem';

export const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const SWEEP_ABI = parseAbi([
  'event Swept(address indexed asset, address indexed destination, uint256 amount, uint256 fee, bool feeToTreasury)',
  'event PayoutDeferred(address indexed asset, uint256 amount)',
]);
const SWEEP_TOPICS = new Set(SWEEP_ABI.map((event) => toEventSelector(event).toLowerCase()));

export interface RpcLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface TransferLog {
  /** The contract that sent the log, in lower case, as all addresses here. */
  readonly emitter: string;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
}

export interface SweepLog {
  readonly deposit: string;
  readonly token: string;
  readonly kind: 'swept' | 'deferred';
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo?: 'treasury' | 'destination';
}

/** One such log in a block proves that logs show every native transfer in it. */
export function isNativeLog({ address }: RpcLog): boolean {
  return address.toLowerCase() === EIP7708_SYSTEM_ADDRESS;
}

/** Returns `null` for anything else, such as an ERC-721 transfer, which carries no data. */
export function readTransferLog({ address, topics, data }: RpcLog): TransferLog | null {
  const [topic, from, to] = topics;
  if (topic?.toLowerCase() !== ERC20_TRANSFER_TOPIC) return null;
  if (from?.length !== 66 || to?.length !== 66 || data.length !== 66) return null;
  const amount = BigInt(data);
  if (amount === 0n) return null;
  return { emitter: address.toLowerCase(), from: toAddress(from), to: toAddress(to), amount };
}

/** Reads the events of a deposit contract. Anybody can send the same ones from another address. */
export function readSweepLog({ address, topics, data }: RpcLog): SweepLog | null {
  if (!SWEEP_TOPICS.has(topics[0]?.toLowerCase() ?? '')) return null;
  const deposit = address.toLowerCase();
  try {
    const { eventName, args } = decodeEventLog({
      abi: SWEEP_ABI,
      data: data as Hex,
      topics: topics as [Hex, ...Hex[]],
    });
    const token = args.asset.toLowerCase();
    if (eventName === 'PayoutDeferred') {
      return { deposit, token, kind: 'deferred', merchantAmount: args.amount, feeAmount: 0n };
    }
    return {
      deposit,
      token,
      kind: 'swept',
      merchantAmount: args.amount,
      feeAmount: args.fee,
      feeTo: args.feeToTreasury ? 'treasury' : 'destination',
    };
  } catch {
    return null;
  }
}

function toAddress(topic: string): string {
  return `0x${topic.slice(26).toLowerCase()}`;
}

// Source keys are part of a transfer's identity in storage, so their format is frozen.

export function buildEvmLogSource(txLocalLogIndex: number): string {
  return `log:${String(txLocalLogIndex)}`;
}

export function buildEvmNativeTxSource(): string {
  return 'tx';
}

export function buildEvmTraceSource(pathIndices: readonly number[]): string {
  return `trace:${pathIndices.map(String).join('.')}`;
}
