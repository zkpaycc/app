import {
  NodeRefusedError,
  callJsonRpc,
  finalityOf,
  type Finality,
  type JsonRpcBatchCall,
  type JsonRpcBatchItemResult,
  type ProviderEntry,
  type RpcProviderPool,
} from '@app/chain';
import type { RegistryClient } from '@zkpay/registry';
import { numberToHex, type Address, type Hex, type RpcLog } from 'viem';
import { broadcast, type BroadcastResult } from '../broadcast.js';
import type { GasMarket } from './evm-fees.js';

export interface EvmReceipt {
  readonly transactionHash: Hex;
  readonly status: Hex;
  readonly logs: readonly RpcLog[];
}

export class EvmChain {
  private readonly finality: Finality;

  constructor(
    network: string,
    registry: RegistryClient,
    private readonly pool: RpcProviderPool,
  ) {
    this.finality = finalityOf(registry, network);
  }

  async callEach(calls: readonly JsonRpcBatchCall[]): Promise<JsonRpcBatchItemResult<Hex>[]> {
    const answers: JsonRpcBatchItemResult<Hex>[] = [];
    for (const chunk of this.inChunks(calls)) {
      const { results } = await this.pool.jsonRpcBatch<Hex>(chunk, { methodClass: 'block' });
      answers.push(...results);
    }
    return answers;
  }

  async readMarket(wallet: Address): Promise<GasMarket & { readonly funds: bigint }> {
    const answers = await this.callEach([
      { method: 'eth_gasPrice', params: [] },
      { method: 'eth_maxPriorityFeePerGas', params: [] },
      { method: 'eth_getBalance', params: [wallet, 'latest'] },
    ]);
    const [gasPrice = 0n, tip = 0n, funds = 0n] = answers.map((answer) => {
      if (!answer.ok) throw new Error(`The price of gas is unknown: ${answer.error.message ?? ''}`);
      return BigInt(answer.result);
    });
    return { gasPrice, tip, funds };
  }

  async readFinalNonce(wallet: Address): Promise<bigint> {
    const { tag, depth } = this.finality;
    let block = tag;
    if (depth > 0n) {
      const height = BigInt(await this.call<Hex>('eth_blockNumber', []));
      block = numberToHex(height > depth ? height - depth : 0n);
    }
    return BigInt(await this.call<Hex>('eth_getTransactionCount', [wallet, block]));
  }

  /** Nodes can lag behind, so the highest answer is right. */
  async readNextNonce(wallet: Address): Promise<bigint> {
    const nonces = await this.pool.readAll(
      'eth_getTransactionCount',
      { methodClass: 'head', requireTransport: 'json-rpc' },
      async (provider, signal) =>
        BigInt(
          await callJsonRpc<Hex>(provider, 'eth_getTransactionCount', [wallet, 'latest'], signal),
        ),
    );
    return nonces.reduce((highest, nonce) => (nonce > highest ? nonce : highest));
  }

  /** The transactions compete for one nonce, so only one of them can have a receipt. */
  async findReceipt(txHashes: readonly string[]): Promise<EvmReceipt | null> {
    const calls = txHashes.map((hash) => ({ method: 'eth_getTransactionReceipt', params: [hash] }));
    for (const chunk of this.inChunks(calls)) {
      const { results } = await this.pool.jsonRpcBatch<EvmReceipt | null>(chunk, {
        methodClass: 'block',
        isInconclusive: (answers) => receiptIn(answers as ReceiptAnswers) === undefined,
      });
      const receipt = receiptIn(results);
      if (receipt !== undefined) return receipt;
      const failed = results.find((answer) => !answer.ok);
      if (failed) throw new Error(`No node could look up a receipt: ${failed.error.message ?? ''}`);
    }
    return null;
  }

  /** Nodes also refuse a transaction that they have already. */
  send(rawTransaction: Hex, txHash: string): Promise<BroadcastResult> {
    return broadcast(this.pool.getProvidersForTransport('json-rpc'), async (provider, signal) => {
      try {
        await callJsonRpc(provider, 'eth_sendRawTransaction', [rawTransaction], signal);
      } catch (error) {
        if (!(error instanceof NodeRefusedError)) throw error;
        if (!(await hasTransaction(provider, txHash, signal))) throw error;
      }
    });
  }

  private async call<T>(method: string, params: readonly unknown[]): Promise<T> {
    return (await this.pool.jsonRpc<T>(method, params, { methodClass: 'block' })).value;
  }

  private inChunks(calls: readonly JsonRpcBatchCall[]): JsonRpcBatchCall[][] {
    const size = this.pool.getMaxBatchSize();
    return Array.from({ length: Math.ceil(calls.length / size) }, (_, index) =>
      calls.slice(index * size, (index + 1) * size),
    );
  }
}

async function hasTransaction(
  provider: ProviderEntry,
  txHash: string,
  signal: AbortSignal,
): Promise<boolean> {
  try {
    return (await callJsonRpc(provider, 'eth_getTransactionByHash', [txHash], signal)) !== null;
  } catch (cause) {
    throw new Error(`Nobody knows whether the node has ${txHash}`, { cause });
  }
}

type ReceiptAnswers = readonly JsonRpcBatchItemResult<EvmReceipt | null>[];

function receiptIn(answers: ReceiptAnswers): EvmReceipt | undefined {
  return answers.flatMap((answer) => (answer.ok && answer.result ? [answer.result] : []))[0];
}
