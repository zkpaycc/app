import { setImmediate } from 'node:timers/promises';
import { RpcProviderPool } from '@app/chain';
import { RequestQueue } from '../request-queue.js';
import type { RpcTransaction } from './solana-vm.js';

interface ChainBlock {
  readonly hash: string;
  readonly parentSlot: number;
  readonly transactions: readonly RpcTransaction[];
}

interface RpcRequest {
  /** The name of the provider that was asked. */
  readonly provider: string;
  readonly method: string;
  readonly params: readonly unknown[];
}

/** What a node knows of the chain. */
export interface SolanaNodeState {
  readonly blocks: ReadonlyMap<number, ChainBlock>;
  readonly tipSlot: number;
  readonly finalizedSlot: number;
}

interface SolanaPoolOptions {
  readonly nodes?: readonly string[];
  readonly grpcUrls?: readonly string[];
  readonly breakerOpenDurationMs?: number;
}

const BLOCK_NOT_AVAILABLE = { code: -32004, message: 'Block not available for slot' };
const SLOT_SKIPPED = { code: -32007, message: 'Slot was skipped, or missing' };

/** When the block of `slot` was made, in seconds since 1970. */
export function blockSeconds(slot: number): number {
  return 1_766_200_000 + slot;
}

/** A Solana RPC node serving scripted blocks, with switches for the ways a node falls short. */
export class SolanaChain {
  finalizedSlot = 0;
  /** `getBlock` says when a block was made. Real nodes may answer `null`. */
  hasBlockTimes = true;
  /** `getBlocks` leaves these slots out, like a node that has not caught up. */
  readonly unlisted = new Set<number>();
  /** Parent slots `getBlock` reports for these slots instead of the real ones. */
  readonly wrongParentSlots = new Map<number, number>();
  /** `getBlock` leaves out the transactions it was asked for. */
  omitsTransactions = false;
  /** `getBlock` accepts `transactionDetails: 'full'`. */
  servesFullBlocks = true;
  /** Requests this returns `true` for get HTTP 503. */
  fails: (request: RpcRequest) => boolean = () => false;
  /** Requests this returns `true` for are answered after all others that are on their way. */
  isSlow: (request: RpcRequest) => boolean = () => false;
  /** Requests this returns a state for are answered by a node that stands there. */
  answersFrom: (request: RpcRequest) => SolanaNodeState | undefined = () => undefined;
  readonly requests: RpcRequest[] = [];

  private readonly blocks = new Map<number, ChainBlock>();
  private readonly queue = new RequestQueue();
  private tipSlot = 0;
  private forks = 0;
  private openRequests = 0;
  mostRequestsAtOnce = 0;

  constructor(readonly network: string) {}

  /** Adds a block on top of the current tip; slots in between count as skipped. */
  addBlock(slot: number, transactions: readonly RpcTransaction[] = []): void {
    const hash = `hash-${String(slot)}${'-fork'.repeat(this.forks)}`;
    this.blocks.set(slot, { hash, parentSlot: this.tipSlot, transactions });
    this.tipSlot = slot;
  }

  /** Drops the blocks above `slot`; the ones added next get other hashes than the dropped ones. */
  rollBackTo(slot: number): void {
    for (const height of [...this.blocks.keys()]) {
      if (height > slot) this.blocks.delete(height);
    }
    this.tipSlot = slot;
    this.forks += 1;
  }

  /** The state of a node that hears nothing more from here on. */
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
    return {
      blockhash: block.hash,
      previousBlockhash: parentHash,
      parentSlot,
      blockHeight: slot,
      blockTime: this.hasBlockTimes ? time : null,
      ...(transactionDetails === 'none' || this.omitsTransactions
        ? {}
        : {
            transactions: block.transactions.map(
              transactionDetails === 'full' ? withoutTopLevelHeights : toAccountsEntry,
            ),
          }),
    };
  }

  /** `grpcUrls` are Yellowstone servers to put next to the RPC nodes. */
  pool({
    nodes = ['node'],
    grpcUrls = [],
    breakerOpenDurationMs = 0,
  }: SolanaPoolOptions = {}): RpcProviderPool {
    const capabilities = { trace: false, archive: false, maxLogRange: 1000, maxOrList: 100 };
    return new RpcProviderPool({
      network: this.network,
      jitterMs: 0,
      breakerOpenDurationMs,
      providers: [
        ...nodes.map((name) => ({
          name,
          url: `https://${name}.example.com`,
          transport: 'json-rpc' as const,
          capabilities,
        })),
        ...grpcUrls.map((url, i) => ({
          name: `grpc-${String(i + 1)}`,
          url,
          transport: 'grpc' as const,
          capabilities,
        })),
      ],
      fetchFn: (input, init) => {
        const provider = new URL(input as string).hostname.split('.')[0] ?? '';
        const { method, params } = JSON.parse(init?.body as string) as Omit<RpcRequest, 'provider'>;
        return this.queue.serve(() => this.respond({ provider, method, params }));
      },
    });
  }

  private async respond(request: RpcRequest): Promise<Response> {
    this.requests.push(request);
    this.openRequests += 1;
    this.mostRequestsAtOnce = Math.max(this.mostRequestsAtOnce, this.openRequests);
    await (this.isSlow(request) ? this.queue.waitForOthers() : setImmediate());
    this.openRequests -= 1;
    return this.fails(request)
      ? new Response('', { status: 503 })
      : Response.json({ jsonrpc: '2.0', id: 1, ...this.answer(request) });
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
        const listed = [...node.blocks.keys()].filter(
          (slot) => slot >= from && slot <= end && !this.unlisted.has(slot),
        );
        return { result: listed };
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
      case 'getTransaction':
        return { result: findTransaction(node, params[0] as string) };
      default:
        return { error: { code: -32601, message: 'Method not found' } };
    }
  }
}

function findTransaction(node: SolanaNodeState, signature: string): object | null {
  for (const [slot, { transactions }] of node.blocks) {
    const found = transactions.find((tx) => tx.transaction.signatures[0] === signature);
    if (found !== undefined) return { slot, version: 0, ...withoutTopLevelHeights(found) };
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

/** The shape of a transaction in `getBlock` with `transactionDetails: 'accounts'`. */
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

/** The same transaction under another signature. */
export function withSignature(tx: RpcTransaction, signature: string): RpcTransaction {
  return { ...tx, transaction: { ...tx.transaction, signatures: [signature] } };
}

/** `count` copies of a transaction, each under its own signature, which starts with `name`. */
export function repeatTransaction(
  tx: RpcTransaction,
  count: number,
  name = 'copy',
): RpcTransaction[] {
  return Array.from({ length: count }, (_, i) => withSignature(tx, `${name}-${String(i)}`));
}
