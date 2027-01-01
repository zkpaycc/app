import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { json } from 'node:stream/consumers';
import { RpcProviderPool } from '@app/chain';
import { providerAt } from '../provider-at.js';
import type { RpcTransaction } from './solana-vm.js';

interface ChainBlock {
  readonly hash: string;
  readonly parentSlot: number;
  readonly transactions: readonly RpcTransaction[];
}

interface RpcRequest {
  readonly method: string;
  readonly params: readonly unknown[];
}

export interface SolanaNodeState {
  readonly blocks: ReadonlyMap<number, ChainBlock>;
  readonly tipSlot: number;
  readonly finalizedSlot: number;
}

const BLOCK_NOT_AVAILABLE = { code: -32004, message: 'Block not available for slot' };
const SLOT_SKIPPED = { code: -32007, message: 'Slot was skipped, or missing' };

function blockSeconds(slot: number): number {
  return 1_766_200_000 + slot;
}

export class SolanaChain {
  finalizedSlot = 0;
  /** How old the newest block is, whatever its own time says. */
  secondsBehind = 0;
  readonly wrongParentSlots = new Map<number, number>();
  omittedField: string | undefined;
  servesFullBlocks = true;
  fails: (request: RpcRequest) => boolean = () => false;
  answersFrom: (request: RpcRequest) => SolanaNodeState | undefined = () => undefined;
  readonly requests: RpcRequest[] = [];

  private readonly blocks = new Map<number, ChainBlock>();
  private tipSlot = 0;
  private forks = 0;

  private readonly server = createServer((request, response) => {
    void json(request).then((body) => {
      const call = body as RpcRequest;
      this.requests.push(call);
      if (this.fails(call)) response.statusCode = 503;
      response.end(JSON.stringify({ jsonrpc: '2.0', id: 1, ...this.answer(call) }));
    });
  });

  private constructor(readonly network: string) {}

  static async start(network: string): Promise<SolanaChain> {
    const chain = new SolanaChain(network);
    await once(chain.server.listen(0, '127.0.0.1'), 'listening');
    return chain;
  }

  stop(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  addBlock(slot: number, transactions: readonly RpcTransaction[] = []): void {
    const hash = `hash-${String(slot)}${'-fork'.repeat(this.forks)}`;
    this.blocks.set(slot, { hash, parentSlot: this.tipSlot, transactions });
    this.tipSlot = slot;
  }

  rollBackTo(slot: number): void {
    for (const height of [...this.blocks.keys()]) {
      if (height > slot) this.blocks.delete(height);
    }
    this.tipSlot = slot;
    this.forks += 1;
  }

  snapshot(): SolanaNodeState {
    const { blocks, tipSlot, finalizedSlot } = this;
    return { blocks: new Map(blocks), tipSlot, finalizedSlot };
  }

  countRequests(method: string): number {
    return this.requests.filter((request) => request.method === method).length;
  }

  blockAt(slot: number): ChainBlock & { readonly parentHash: string; readonly time: number } {
    const block = this.blocks.get(slot);
    if (block === undefined) throw new RangeError(`No block at slot ${String(slot)}`);
    return { ...block, ...this.placeInChain(slot, block, this.blocks) };
  }

  private placeInChain(
    slot: number,
    { parentSlot }: ChainBlock,
    blocks: SolanaNodeState['blocks'],
  ): Pick<ChainBlock, 'parentSlot'> & { readonly parentHash: string; readonly time: number } {
    return {
      parentSlot: this.wrongParentSlots.get(slot) ?? parentSlot,
      parentHash: blocks.get(parentSlot)?.hash ?? 'hash-before-the-first-block',
      time: blockSeconds(slot),
    };
  }

  blockResponse(
    slot: number,
    transactionDetails = 'accounts',
    { blocks }: SolanaNodeState = this.snapshot(),
  ): object | null {
    const block = blocks.get(slot);
    if (block === undefined) return null;
    const { parentSlot, parentHash, time } = this.placeInChain(slot, block, blocks);
    const response = {
      blockhash: block.hash,
      previousBlockhash: parentHash,
      parentSlot,
      blockHeight: slot,
      blockTime: time,
      transactions: block.transactions.map(
        transactionDetails === 'full' ? withoutTopLevelHeights : toAccountsEntry,
      ),
    };
    return Object.fromEntries(
      Object.entries(response).filter(([field]) => field !== this.omittedField),
    );
  }

  private get url(): string {
    const { port } = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${String(port)}`;
  }

  pool({ next, grpcUrl }: { next?: SolanaChain; grpcUrl?: string } = {}): RpcProviderPool {
    const providers = [providerAt(this.url)];
    if (next) providers.push(providerAt(next.url, { name: 'next' }));
    if (grpcUrl) providers.push(providerAt(grpcUrl, { name: 'grpc', transport: 'grpc' }));
    return new RpcProviderPool({ network: this.network, providers });
  }

  private answer(request: RpcRequest): object {
    const { method, params } = request;
    const node = this.answersFrom(request) ?? this.snapshot();
    const lastSlot = (commitment: string): number =>
      commitment === 'finalized' ? node.finalizedSlot : node.tipSlot;

    switch (method) {
      case 'getSlot': {
        const { commitment } = params[0] as { commitment: string };
        return { result: lastSlot(commitment) };
      }
      case 'getBlocks': {
        const [from, to, { commitment }] = params as [number, number, { commitment: string }];
        const end = Math.min(to, lastSlot(commitment));
        return { result: [...node.blocks.keys()].filter((slot) => slot >= from && slot <= end) };
      }
      case 'getBlock': {
        const [slot, config] = params as [
          number,
          { commitment: string; transactionDetails: string },
        ];
        if (config.transactionDetails === 'full' && !this.servesFullBlocks) {
          return { error: { code: -32602, message: 'Full blocks are not served' } };
        }
        if (slot > lastSlot(config.commitment)) return { error: BLOCK_NOT_AVAILABLE };
        const result = this.blockResponse(slot, config.transactionDetails, node);
        return result === null ? { error: SLOT_SKIPPED } : { result };
      }
      case 'getTransaction': {
        const [signature, { commitment }] = params as [string, { commitment: string }];
        return { result: findTransaction(node.blocks, signature, lastSlot(commitment)) };
      }
      case 'getAccountInfo': {
        const [, { commitment }] = params as [string, { commitment: string }];
        const unixTimestamp = Math.floor(Date.now() / 1_000) - this.secondsBehind;
        const info = { slot: lastSlot(commitment), unixTimestamp };
        return { result: { value: { data: { parsed: { type: 'clock', info } } } } };
      }
      default:
        return { error: { code: -32601, message: 'Method not found' } };
    }
  }
}

function findTransaction(
  blocks: SolanaNodeState['blocks'],
  signature: string,
  lastSlot: number,
): object | null {
  for (const [slot, { transactions }] of blocks) {
    const found = transactions.find((tx) => tx.transaction.signatures[0] === signature);
    if (found !== undefined && slot <= lastSlot) {
      return { slot, blockTime: blockSeconds(slot), ...withoutTopLevelHeights(found) };
    }
  }
  return null;
}

/** Nodes older than Agave 2 report no stack height on top-level instructions. */
function withoutTopLevelHeights(tx: RpcTransaction): object {
  const { message } = tx.transaction;
  return {
    ...tx,
    transaction: {
      ...tx.transaction,
      message: {
        ...message,
        instructions: message.instructions.map((ix) => ({ ...ix, stackHeight: null })),
      },
    },
  };
}

function toAccountsEntry(tx: RpcTransaction): object {
  const { message, signatures } = tx.transaction;
  const { loadedAddresses } = tx.meta;
  const loaded = [...loadedAddresses.writable, ...loadedAddresses.readonly];
  return {
    transaction: {
      signatures,
      accountKeys: [
        ...message.accountKeys.map((pubkey) => ({ pubkey, source: 'transaction' })),
        ...loaded.map((pubkey) => ({ pubkey, source: 'lookupTable' })),
      ],
    },
    meta: {
      err: tx.meta.err,
      preBalances: tx.meta.preBalances,
      postBalances: tx.meta.postBalances,
      preTokenBalances: tx.meta.preTokenBalances,
      postTokenBalances: tx.meta.postTokenBalances,
    },
  };
}
