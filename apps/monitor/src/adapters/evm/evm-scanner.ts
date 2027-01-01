import {
  assertKeepsUp,
  callJsonRpc,
  highest,
  reachesHeight,
  resultOf,
  type BatchAnswers,
  type CompanyAnswer,
  type Finality,
  type ProviderEntry,
  type RpcProviderPool,
} from '@app/chain';
import type {
  BlockData,
  BlockHeader,
  BlockScanner,
  TransactionMoves,
  TransactionQuestion,
  TransactionView,
} from '../../core/adapter.js';
import type { EvmNetwork } from './evm-network.js';
import { EvmRecordReader } from './evm-records.js';
import {
  toHeader,
  toHex,
  toQuantity,
  type RpcBlock,
  type RpcReceipt,
  type RpcTransaction,
} from './evm-rpc.js';

type ContentAnswers = BatchAnswers<[RpcBlock | null, readonly RpcReceipt[] | null]>;
type TransactionAnswers = BatchAnswers<
  [RpcReceipt | null, RpcTransaction | null, RpcBlock | null, RpcBlock | null]
>;

interface BlockContent {
  readonly header: BlockHeader;
  readonly providerName: string;
  readonly transactions: RpcBlock['transactions'];
  readonly receipts: readonly RpcReceipt[];
}

export class EvmScanner implements BlockScanner {
  private readonly records: EvmRecordReader;

  constructor(
    private readonly network: EvmNetwork,
    private readonly pool: RpcProviderPool,
    private readonly finality: Finality,
  ) {
    this.records = new EvmRecordReader(network);
  }

  tip(atLeast: bigint): Promise<bigint> {
    return this.pool.jsonRpc(
      'eth_blockNumber',
      [],
      { methodClass: 'head', ...reachesHeight(atLeast) },
      toQuantity,
    );
  }

  async finalHeight(): Promise<bigint> {
    const { tag, depth } = this.finality;
    const heights = await this.pool.readAll(
      'eth_getBlockByNumber',
      { methodClass: 'finality', requireTransport: 'json-rpc' },
      async (provider, signal) => {
        const params = [tag, false];
        const head = await callJsonRpc<RpcBlock>(provider, 'eth_getBlockByNumber', params, signal);
        return toHeader(need(head, `"${tag}" block`)).number;
      },
    );
    return highest(heights) - depth;
  }

  async readBlock(height: bigint, hash?: string): Promise<BlockData> {
    const { header, providerName, transactions, receipts } = await this.readContent(height, hash);
    return { header, providerName, ...this.records.read(transactions, receipts) };
  }

  /** One provider answers for the transaction, its block and what is final. */
  viewTransaction({
    txHash,
    height,
    besides,
  }: TransactionQuestion): AsyncIterable<CompanyAnswer<TransactionView>> {
    const { tag, depth } = this.finality;
    return this.pool.jsonRpcBatchEach(
      [
        { method: 'eth_getTransactionReceipt', params: [txHash] },
        { method: 'eth_getTransactionByHash', params: [txHash] },
        { method: 'eth_getBlockByNumber', params: [toHex(height), false] },
        { method: 'eth_getBlockByNumber', params: [tag, false] },
      ],
      { methodClass: 'transaction', besides },
      ([receipt, transaction, block, head]: TransactionAnswers) => {
        const { number, time } = toHeader(need(resultOf(head), `"${tag}" block`));
        assertKeepsUp(time);
        const found = this.toMoves(resultOf(receipt), resultOf(transaction), resultOf(block));
        return { finalHeight: number - depth, found };
      },
    );
  }

  /** `block` is the one at the height where the transaction should be. */
  private toMoves(
    receipt: RpcReceipt | null,
    transaction: RpcTransaction | null,
    block: RpcBlock | null,
  ): TransactionMoves | null {
    if (receipt === null && transaction?.blockNumber == null) return null;
    if (receipt === null || transaction === null) {
      throw new Error('The node has only the receipt or only the transaction');
    }
    const found = {
      height: BigInt(receipt.blockNumber),
      blockHash: receipt.blockHash.toLowerCase(),
      ...this.records.read([transaction], [receipt]),
    };
    const header = block && toHeader(block);
    if (header?.number !== found.height) return found;
    if (header.hash === found.blockHash) return { ...found, time: header.time };
    throw new Error(`The receipt does not fit block ${header.number.toString(10)}`);
  }

  private async readContent(height: bigint, hash: string | undefined): Promise<BlockContent> {
    const withTransactions = !this.network.expectsNativeLogs(height);
    const content = await this.pool.jsonRpcBatch(
      [
        hash === undefined
          ? { method: 'eth_getBlockByNumber', params: [toHex(height), withTransactions] }
          : { method: 'eth_getBlockByHash', params: [hash, withTransactions] },
        { method: 'eth_getBlockReceipts', params: [hash ?? toHex(height)] },
      ],
      {
        methodClass: 'block',
        isSuitable: servesReceipts,
        isInconclusive: (found) => found === null,
      },
      (answers: ContentAnswers, { name }: ProviderEntry) => toContent(height, answers, name),
    );
    if (content === null) {
      throw new Error(`No node of ${this.network.id} has block ${height.toString(10)}`);
    }
    return content;
  }
}

/** Refuses receipts of another block, as a provider can have nodes on different forks. */
function toContent(
  height: bigint,
  [blockAnswer, receiptsAnswer]: ContentAnswers,
  providerName: string,
): BlockContent | null {
  const block = resultOf(blockAnswer);
  const receipts = block && resultOf(receiptsAnswer);
  if (block === null || receipts === null) return null;
  const { hash, transactions } = block;
  const isComplete =
    BigInt(block.number) === height &&
    receipts.length === transactions.length &&
    receipts.every(({ blockHash }) => blockHash.toLowerCase() === hash.toLowerCase());
  if (!isComplete) throw new Error(`The receipts do not fit block ${height.toString(10)}`);
  return { header: toHeader(block), providerName, transactions, receipts };
}

function servesReceipts({ capabilities }: ProviderEntry): boolean {
  return capabilities.blockReceipts !== false;
}

function need<T>(value: T | null, what: string): T {
  if (value === null) throw new Error(`The node has no ${what}`);
  return value;
}
