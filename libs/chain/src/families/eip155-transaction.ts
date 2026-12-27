import { EIP7708_SYSTEM_ADDRESS } from '@zkpay/sdk/evm';
import { getAddress, isHex, type Hex } from 'viem';
import { finalityOf } from '../finality.js';
import { callJsonRpc } from '../json-rpc.js';
import type { GetTransactionResult, TransactionTransfer } from '../transaction.js';
import type { GetTransactionContext } from './contract.js';

const ERC20_TRANSFER_TOPIC =
  '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

interface RpcLog {
  readonly address: string;
  readonly topics: readonly string[];
  readonly data: string;
}

interface RpcReceipt {
  readonly transactionHash: Hex;
  readonly blockNumber: Hex;
  readonly status?: Hex;
  readonly logs: readonly RpcLog[];
}

interface RpcTransaction {
  readonly hash: Hex;
  readonly from: string;
  readonly to: string | null;
  readonly value: Hex;
}

interface RpcBlockHeader {
  readonly number: Hex;
}

/** Pure generic EVM transaction lookup — zero zkpay business logic. */
export async function getEip155Transaction({
  network,
  txHash,
  pool,
  registry,
  confirmations,
  signal,
}: GetTransactionContext): Promise<GetTransactionResult> {
  const { caip2 } = network;
  const finality = finalityOf(registry, caip2, confirmations);
  const nativeAsset =
    registry
      .getSnapshot()
      .assets.find((asset) => asset.network === caip2 && asset.standard === 'native')?.id ??
    `${caip2}/slip44:60`;

  const withSignal = (providerSignal: AbortSignal): AbortSignal =>
    signal === undefined ? providerSignal : AbortSignal.any([providerSignal, signal]);

  const receipt = await pool.read<RpcReceipt | null>(
    'eth_getTransactionReceipt',
    {
      methodClass: 'transaction',
      requireTransport: 'json-rpc',
      isInconclusive: (value) => value === null,
    },
    (provider, providerSignal) =>
      callJsonRpc<RpcReceipt | null>(
        provider,
        'eth_getTransactionReceipt',
        [txHash],
        withSignal(providerSignal),
      ),
  );

  if (receipt === null) {
    const headHex = await pool.read<Hex>(
      'eth_blockNumber',
      { methodClass: 'head', requireTransport: 'json-rpc' },
      (provider, providerSignal) =>
        callJsonRpc<Hex>(provider, 'eth_blockNumber', [], withSignal(providerSignal)),
    );
    return { status: 'not_found', headBlock: parseHexQuantity(headHex) };
  }

  const blockNumber = parseHexQuantity(receipt.blockNumber);
  const succeeded = receipt.status === undefined ? true : parseHexQuantity(receipt.status) === 1n;

  const [tx, finalized] = await Promise.all([
    pool.read<RpcTransaction | null>(
      'eth_getTransactionByHash',
      { methodClass: 'transaction', requireTransport: 'json-rpc' },
      (provider, providerSignal) =>
        callJsonRpc<RpcTransaction | null>(
          provider,
          'eth_getTransactionByHash',
          [txHash],
          withSignal(providerSignal),
        ),
    ),
    isEip155BlockFinalized(blockNumber, finality, pool, withSignal),
  ]);

  const transfers: TransactionTransfer[] = [];
  if (succeeded) {
    if (tx !== null && tx.to !== null) {
      const value = parseHexQuantity(tx.value);
      if (value > 0n) {
        transfers.push({
          asset: nativeAsset,
          to: safeChecksum(tx.to),
          from: safeChecksum(tx.from),
          amount: value,
          source: 'tx',
        });
      }
    }
    for (let i = 0; i < receipt.logs.length; i += 1) {
      const log = receipt.logs[i];
      if (log === undefined) continue;
      const parsed = parseTransferLog(log, caip2, nativeAsset, i);
      if (parsed !== null) transfers.push(parsed);
    }
  }

  return {
    status: 'found',
    transaction: {
      network: caip2,
      txHash: receipt.transactionHash.toLowerCase(),
      status: succeeded ? 'succeeded' : 'failed',
      finalized,
      blockNumber,
      transfers,
    },
  };
}

async function isEip155BlockFinalized(
  txBlock: bigint,
  finality: { readonly tag: string; readonly depth: bigint },
  pool: GetTransactionContext['pool'],
  withSignal: (providerSignal: AbortSignal) => AbortSignal,
): Promise<boolean> {
  if (finality.depth > 0n) {
    const headHex = await pool.read<Hex>(
      'eth_blockNumber',
      {
        methodClass: 'finality',
        requireTransport: 'json-rpc',
        isInconclusive: (hex) => parseHexQuantity(hex) < txBlock + finality.depth,
        best: (values) =>
          values.reduce((a, b) => (parseHexQuantity(b) > parseHexQuantity(a) ? b : a)),
      },
      (provider, providerSignal) =>
        callJsonRpc<Hex>(provider, 'eth_blockNumber', [], withSignal(providerSignal)),
    );
    return parseHexQuantity(headHex) >= txBlock + finality.depth;
  }
  if (finality.tag === 'latest') {
    return true;
  }
  const finalBlock = await pool.read<RpcBlockHeader | null>(
    'eth_getBlockByNumber',
    {
      methodClass: 'finality',
      requireTransport: 'json-rpc',
      isInconclusive: (block) => block === null || parseHexQuantity(block.number) < txBlock,
      best: (blocks) =>
        blocks.reduce((a, b) => {
          if (a === null) return b;
          if (b === null) return a;
          return parseHexQuantity(b.number) >= parseHexQuantity(a.number) ? b : a;
        }),
    },
    (provider, providerSignal) =>
      callJsonRpc<RpcBlockHeader | null>(
        provider,
        'eth_getBlockByNumber',
        [finality.tag, false],
        withSignal(providerSignal),
      ),
  );
  return finalBlock !== null && parseHexQuantity(finalBlock.number) >= txBlock;
}

function parseTransferLog(
  log: RpcLog,
  network: string,
  nativeAsset: string,
  logIndex: number,
): TransactionTransfer | null {
  const [topic, fromTopic, toTopic] = log.topics;
  if (topic?.toLowerCase() !== ERC20_TRANSFER_TOPIC) return null;
  if (fromTopic?.length !== 66 || toTopic?.length !== 66 || log.data.length !== 66) return null;
  const amount = BigInt(log.data);
  if (amount === 0n) return null;

  const isNative = log.address.toLowerCase() === EIP7708_SYSTEM_ADDRESS;
  const asset = isNative ? nativeAsset : `${network}/erc20:${safeChecksum(log.address)}`;
  return {
    asset,
    to: safeChecksum(`0x${toTopic.slice(26)}`),
    from: safeChecksum(`0x${fromTopic.slice(26)}`),
    amount,
    source: `log:${String(logIndex)}`,
  };
}

function parseHexQuantity(value: unknown): bigint {
  if (!isHex(value)) throw new Error(`Expected hex quantity, got ${String(value)}`);
  return BigInt(value);
}

function safeChecksum(address: string): string {
  try {
    return getAddress(address);
  } catch {
    return address;
  }
}
