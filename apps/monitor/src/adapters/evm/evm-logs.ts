import {
  EIP7708_SYSTEM_ADDRESS,
  EVM_EVENT_TOPICS,
  EVM_ZERO_ADDRESS,
  ZKPAY_DEPOSIT_FACTORY_ABI,
} from '@zkpay/chains/evm';
import { decodeEventLog, type Hex } from 'viem';

export const ERC20_TRANSFER_TOPIC = EVM_EVENT_TOPICS.erc20Transfer;

const SWEEP_TOPICS = new Set<string>([EVM_EVENT_TOPICS.swept, EVM_EVENT_TOPICS.payoutDeferred]);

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
}

export function isNativeLog({ address }: RpcLog): boolean {
  return address.toLowerCase() === EIP7708_SYSTEM_ADDRESS;
}

export function readTransferLog(
  { address, topics, data }: RpcLog,
  factory: string,
): TransferLog | null {
  const topic = topics[0]?.toLowerCase();
  if (topic === EVM_EVENT_TOPICS.received) {
    if (address.toLowerCase() !== factory.toLowerCase()) return null;
    try {
      const { eventName, args } = decodeEventLog({
        abi: ZKPAY_DEPOSIT_FACTORY_ABI,
        data: data as Hex,
        topics: topics as [Hex, ...Hex[]],
      });
      if (eventName !== 'Received' || args.amount === 0n) return null;
      const asset = args.asset.toLowerCase();
      return {
        emitter: address.toLowerCase(),
        from: args.from.toLowerCase(),
        to: args.deposit.toLowerCase(),
        amount: args.amount,
        isReceived: true,
        asset: asset === EVM_ZERO_ADDRESS ? null : asset,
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
  factory: string,
): SweepLog | null {
  if (!SWEEP_TOPICS.has(topics[0]?.toLowerCase() ?? '')) return null;
  if (address.toLowerCase() !== factory.toLowerCase()) return null;
  try {
    const { eventName, args } = decodeEventLog({
      abi: ZKPAY_DEPOSIT_FACTORY_ABI,
      data: data as Hex,
      topics: topics as [Hex, ...Hex[]],
    });
    if (eventName !== 'PayoutDeferred' && eventName !== 'Swept') return null;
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
