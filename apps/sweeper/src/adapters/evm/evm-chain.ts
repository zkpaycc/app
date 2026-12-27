import {
  NodeRefusedError,
  callJsonRpc,
  describeError,
  finalityOf,
  isContractFailure,
  resultOf,
  type BatchAnswers,
  type JsonRpcBatchCall,
  type JsonRpcBatchItemResult,
  type ProviderEntry,
  type RpcMethodClass,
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

export interface Question extends JsonRpcBatchCall {
  /** Without it, `0x` is no answer. */
  readonly mayBeEmpty?: true;
}

type Answer<T = Hex> = JsonRpcBatchItemResult<T>;

export class EvmChain {
  private readonly finality: { readonly tag: string; readonly depth: bigint };

  constructor(
    network: string,
    registry: RegistryClient,
    private readonly pool: RpcProviderPool,
    confirmations?: number,
  ) {
    this.finality = finalityOf(registry, network, confirmations);
  }

  /** One node has to answer all of it. That a contract fails is an answer too. */
  async ask<Questions extends Readonly<Record<string, Question>>>(
    methodClass: RpcMethodClass,
    questions: Questions,
  ): Promise<{ readonly [Name in keyof Questions]: Answer }> {
    const asked = Object.values(questions);
    const hasGaps = (answers: readonly Answer[]): boolean => listGaps(asked, answers).length > 0;
    const answers = await this.askAtOnce<Hex>(methodClass, asked, hasGaps);
    assertNoGaps(asked, answers);
    const named = Object.keys(questions).map((name, index) => [name, answers[index]]);
    return Object.fromEntries(named) as { [Name in keyof Questions]: Answer };
  }

  async readMarket(wallet: Address): Promise<GasMarket & { readonly funds: bigint }> {
    const { gasPrice, tip, funds } = await this.ask('block', {
      gasPrice: { method: 'eth_gasPrice', params: [] },
      tip: { method: 'eth_maxPriorityFeePerGas', params: [] },
      funds: { method: 'eth_getBalance', params: [wallet, 'latest'] },
    });
    return {
      gasPrice: BigInt(resultOf(gasPrice)),
      tip: BigInt(resultOf(tip)),
      funds: BigInt(resultOf(funds)),
    };
  }

  async readFinalNonce(wallet: Address): Promise<bigint> {
    let blockTag = this.finality.tag;
    if (this.finality.depth > 0n) {
      const head = BigInt(
        await this.pool.jsonRpc<Hex>('eth_blockNumber', [], { methodClass: 'head' }),
      );
      const finalHeight = head > this.finality.depth ? head - this.finality.depth : 0n;
      blockTag = numberToHex(finalHeight);
    }
    const nonce = await this.pool.jsonRpc<Hex>(
      'eth_getTransactionCount',
      [wallet, blockTag],
      { methodClass: 'block' },
    );
    return BigInt(nonce);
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
    const questions = txHashes.map((hash) => ({
      method: 'eth_getTransactionReceipt',
      params: [hash],
    }));
    const size = this.pool.getMaxBatchSize();
    for (let start = 0; start < questions.length; start += size) {
      const chunk = questions.slice(start, start + size);
      const answers = await this.askAtOnce<EvmReceipt | null>(
        'block',
        chunk,
        (receipts) => receiptIn(receipts) === undefined,
      );
      const receipt = receiptIn(answers);
      if (receipt !== undefined) return receipt;
      assertNoGaps(chunk, answers);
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

  private askAtOnce<T>(
    methodClass: RpcMethodClass,
    questions: readonly Question[],
    isInconclusive: (answers: readonly Answer<T>[]) => boolean,
  ): Promise<readonly Answer<T>[]> {
    const countGaps = (answers: readonly Answer<T>[]): number => listGaps(questions, answers).length;
    return this.pool.jsonRpcBatch<readonly T[], readonly Answer<T>[]>(
      questions,
      {
        methodClass,
        isInconclusive,
        best: (tries) => tries.reduce((a, b) => (countGaps(b) < countGaps(a) ? b : a)),
      },
      (answers: BatchAnswers<readonly T[]>) => answers,
    );
  }
}

function assertNoGaps(questions: readonly Question[], answers: readonly Answer<unknown>[]): void {
  const gaps = listGaps(questions, answers);
  if (gaps.length > 0) throw new Error(`No node answers ${gaps.join(', ')}`);
}

function listGaps(questions: readonly Question[], answers: readonly Answer<unknown>[]): string[] {
  return questions.flatMap(({ method, mayBeEmpty = false }, index) => {
    const answer = answers[index];
    if (answer?.ok) return answer.result === '0x' && !mayBeEmpty ? [`${method}: 0x`] : [];
    if (answer === undefined || isContractFailure(answer.error)) return [];
    return [`${method}: ${describeError(answer.error)}`];
  });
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

function receiptIn(answers: readonly Answer<EvmReceipt | null>[]): EvmReceipt | undefined {
  return answers.flatMap((answer) => (answer.ok && answer.result ? [answer.result] : []))[0];
}
