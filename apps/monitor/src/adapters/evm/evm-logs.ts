import { EIP7708_SYSTEM_ADDRESS } from '@zkpay/sdk/evm';
import { decodeEventLog, parseAbi, toEventSelector, zeroAddress, type Hex } from 'viem';

export const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const RECEIVED_ABI = parseAbi([
  'event Received(address indexed deposit, address indexed from, address indexed asset, uint256 amount)',
]);
const RECEIVED_TOPIC = toEventSelector(RECEIVED_ABI[0]).toLowerCase();

const SWEEP_ABI = parseAbi([
  'event Swept(address indexed deposit, address indexed asset, address indexed destination, bytes32 digest, uint256 amount, uint256 fee, bool feeToTreasury)',
  'event PayoutDeferred(address indexed deposit, address indexed asset, uint256 amount)',
]);
const SWEEP_TOPICS = new Set(SWEEP_ABI.map((event) => toEventSelector(event).toLowerCase()));

export interface RpcLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

export interface TransferLog {
  readonly emitter: string;
  readonly from: string;
  readonly to: string;
  readonly amount: bigint;
  readonly isReceived?: boolean;
  readonly asset?: string | null;
}

export interface SweepLog {
  readonly deposit: string;
  readonly token: string;
  readonly kind: 'swept' | 'deferred';
  readonly merchantAmount: bigint;
  readonly feeAmount: bigint;
  readonly feeTo?: 'treasury' | 'destination';
}

export function isNativeLog({ address }: RpcLog): boolean {
  return address.toLowerCase() === EIP7708_SYSTEM_ADDRESS;
}

export function readTransferLog(
  { address, topics, data }: RpcLog,
  factory?: string,
): TransferLog | null {
  const topic = topics[0]?.toLowerCase();
  if (topic === RECEIVED_TOPIC) {
    if (factory === undefined || address.toLowerCase() !== factory.toLowerCase()) return null;
    try {
      const { args } = decodeEventLog({
        abi: RECEIVED_ABI,
        data: data as Hex,
        topics: topics as [Hex, ...Hex[]],
      });
      if (args.amount === 0n) return null;
      const asset = args.asset.toLowerCase();
      return {
        emitter: address.toLowerCase(),
        from: args.from.toLowerCase(),
        to: args.deposit.toLowerCase(),
        amount: args.amount,
        isReceived: true,
        asset: asset === zeroAddress ? null : asset,
      };
    } catch {
      return null;
    }
  }
  const [, from, to] = topics;
  if (topic !== ERC20_TRANSFER_TOPIC) return null;
  if (from?.length !== 66 || to?.length !== 66 || data.length !== 66) return null;
  const amount = BigInt(data);
  if (amount === 0n) return null;
  return { emitter: address.toLowerCase(), from: toAddress(from), to: toAddress(to), amount };
}

export function readSweepLog(
  { address, topics, data }: RpcLog,
  factory?: string,
): SweepLog | null {
  if (!SWEEP_TOPICS.has(topics[0]?.toLowerCase() ?? '')) return null;
  if (factory !== undefined && address.toLowerCase() !== factory.toLowerCase()) return null;
  try {
    const { eventName, args } = decodeEventLog({
      abi: SWEEP_ABI,
      data: data as Hex,
      topics: topics as [Hex, ...Hex[]],
    });
    const deposit = args.deposit.toLowerCase();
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

// Stored as part of a transfer's identity, so the format of these keys must never change.

export function buildEvmLogSource(txLocalLogIndex: number): string {
  return `log:${String(txLocalLogIndex)}`;
}

export function buildEvmNativeTxSource(): string {
  return 'tx';
}

export function buildEvmTraceSource(pathIndices: readonly number[]): string {
  return `trace:${pathIndices.map(String).join('.')}`;
}
