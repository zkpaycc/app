import { encodeAbiParameters, pad, toEventSelector, toHex, type Hex } from 'viem';
import type { JsonRpcTestServer } from './json-rpc-server.js';

const TRANSFER = toEventSelector('Transfer(address,address,uint256)');
const PAYER: Hex = `0x${'12'.repeat(20)}`;

export interface TokenTransfer {
  readonly txHash: Hex;
  readonly token: Hex;
  readonly to: Hex;
  readonly amount: bigint;
}

interface EvmBlock {
  readonly height: bigint;
  readonly hash: Hex;
  readonly parentHash: Hex;
  readonly time: Date;
  readonly transfers: readonly TokenTransfer[];
}

/** The chain that one node shows, from block 1. */
export class EvmChain {
  private constructor(private blocks: readonly EvmBlock[]) {}

  static ofLength(length: number): EvmChain {
    const chain = new EvmChain([]);
    chain.addBlocks(length);
    return chain;
  }

  addBlock(...transfers: readonly TokenTransfer[]): void {
    const parent = this.blocks.at(-1);
    const height = (parent?.height ?? 0n) + 1n;
    const hash = pad(toHex(height));
    const parentHash = parent?.hash ?? pad('0x0');
    this.blocks = [...this.blocks, { height, hash, parentHash, time: new Date(), transfers }];
  }

  addBlocks(count: number): void {
    for (let added = 0; added < count; added += 1) this.addBlock();
  }

  showSameAs(other: EvmChain): void {
    this.blocks = other.blocks;
  }

  changeNewest(change: Partial<EvmBlock>): void {
    this.blocks = this.blocks.map((block, index) =>
      index === this.blocks.length - 1 ? { ...block, ...change } : block,
    );
  }

  answers(): JsonRpcTestServer['answers'] {
    const showBlock = (id: string, isFull: boolean): { readonly result: object | null } => ({
      result: this.show(id, isFull),
    });
    return {
      eth_blockNumber: () => ({ result: toHex(this.blocks.length) }),
      eth_getBlockByNumber: showBlock,
      eth_getBlockByHash: showBlock,
      eth_getBlockReceipts: (id: string) => {
        const block = this.find(id);
        return { result: block?.transfers.map((transfer) => toReceipt(block, transfer)) ?? null };
      },
      eth_getTransactionReceipt: (txHash: string) => ({
        result: this.showTransaction(txHash, toReceipt),
      }),
      eth_getTransactionByHash: (txHash: string) => ({
        result: this.showTransaction(txHash, toTransaction),
      }),
    };
  }

  private find(id: string): EvmBlock | undefined {
    if (id === 'latest') return this.blocks.at(-1);
    return this.blocks.find(({ height, hash }) => hash === id || toHex(height) === id);
  }

  private show(id: string, isFull: boolean): object | null {
    const block = this.find(id);
    if (block === undefined) return null;
    return {
      number: toHex(block.height),
      hash: block.hash,
      parentHash: block.parentHash,
      timestamp: toHex(Math.floor(block.time.getTime() / 1_000)),
      transactions: block.transfers.map((transfer) =>
        isFull ? toTransaction(block, transfer) : transfer.txHash,
      ),
    };
  }

  private showTransaction(
    wanted: string,
    show: (block: EvmBlock, transfer: TokenTransfer) => object,
  ): object | null {
    for (const block of this.blocks) {
      const transfer = block.transfers.find(({ txHash }) => txHash === wanted);
      if (transfer !== undefined) return show(block, transfer);
    }
    return null;
  }
}

function toTransaction({ height }: EvmBlock, { txHash, token }: TokenTransfer): object {
  return { hash: txHash, from: PAYER, to: token, value: '0x0', blockNumber: toHex(height) };
}

function toReceipt({ height, hash }: EvmBlock, transfer: TokenTransfer): object {
  const { txHash, token, to, amount } = transfer;
  return {
    transactionHash: txHash,
    blockHash: hash,
    blockNumber: toHex(height),
    from: PAYER,
    status: '0x1',
    logs: [
      {
        address: token,
        topics: [TRANSFER, pad(PAYER), pad(to)],
        data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
      },
    ],
  };
}
