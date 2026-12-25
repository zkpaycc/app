import { GrpcChannels, GrpcStatusError, type GrpcStream } from '../../grpc/channels.js';
import type { RpcProviderPool } from '../../provider-pool.js';
import type { ProviderEntry } from '../../rpc-config.js';
import type { AccountFilter } from './account-filter.js';
import {
  COMMITMENT_CONFIRMED,
  SubscribeRequest,
  SubscribeUpdate,
  TOKEN_ACCOUNTS_BALANCE_CHANGED,
  type BlockMetaMessage,
  type SubscribeRequestMessage,
} from './messages.js';
import { toYellowstoneTransaction, type YellowstoneTransaction } from './transaction.js';

const KEEP_ALIVE_ID = 1;
const SKIP_UNKNOWN_FIELDS = { readUnknownField: false };
const PATH_SUBSCRIBE = '/geyser.Geyser/Subscribe';

/** Solana makes about four blocks a second, so a longer pause means a dead or stalled provider. */
const BLOCK_TIMEOUT_MS = 15_000;
/** Every update sends the whole filter again, so accounts added close together share one. */
const MIN_UPDATE_DELAY_MS = 100;
/** The upload speed to plan for, about 1 MB a second. The filter of 10 million accounts is 67 MB. */
const UPLOAD_BYTES_PER_MS = 1_000;

/** A confirmed block with only the transactions that touched a subscribed account. */
export interface YellowstoneBlock {
  readonly slot: bigint;
  readonly blockhash: string;
  readonly parentSlot: bigint;
  readonly parentBlockhash: string;
  readonly time: Date;
  readonly transactions: readonly YellowstoneTransaction[];
  /** An account was added too late for the provider to look for it in this block. */
  readonly filterIsBehind: boolean;
}

export interface YellowstoneSubscription {
  readonly signal: AbortSignal;
  readonly accounts: AccountFilter;
  /** The last slot the caller has. Read again for every provider tried. */
  readonly resumeAfter: () => Promise<bigint | undefined>;
  /** Adds the accounts known by now. Called at the end of each block. */
  readonly refreshAccounts: () => Promise<void>;
  readonly onBlock: (block: YellowstoneBlock) => Promise<void>;
}

/**
 * Streams every confirmed block's header with the transactions that touch the given accounts, or a
 * token account they own. Each header names its parent, so a caller can prove no block is missing.
 *
 * The stream resumes after the caller's last slot where the provider still has it. Otherwise it
 * starts at the present, and the caller has to fill the gap.
 */
export class YellowstoneClient {
  private readonly channels = new GrpcChannels();

  constructor(private readonly pool: RpcProviderPool) {}

  async subscribe(subscription: YellowstoneSubscription): Promise<void> {
    await this.pool.stream('grpc', subscription.signal, async (provider) => {
      const fromSlot = await subscription.resumeAfter();
      const resumed = await this.receive(provider, subscription, fromSlot);
      if (resumed === 'refused') await this.receive(provider, subscription, undefined);
    });
  }

  close(): void {
    this.channels.close();
  }

  /** Returns `refused` when a request to resume is answered with an error, whose code varies. */
  private async receive(
    provider: ProviderEntry,
    { signal, accounts, refreshAccounts, onBlock }: YellowstoneSubscription,
    fromSlot: bigint | undefined,
  ): Promise<'ended' | 'refused'> {
    const request = encodeRequest(accounts, fromSlot);
    const timeoutMs = BLOCK_TIMEOUT_MS + Math.ceil(request.length / UPLOAD_BYTES_PER_MS);
    const assembler = new BlockAssembler(fromSlot);
    let lastBlockAt = Date.now();
    const stream = this.channels.openStream(provider, PATH_SUBSCRIBE, {
      signal,
      silenceTimeoutMs: timeoutMs,
      async onMessage(message) {
        const { update } = SubscribeUpdate.fromBinary(message, SKIP_UNKNOWN_FIELDS);
        if (update.oneofKind === 'ping') {
          if (Date.now() - lastBlockAt > timeoutMs) {
            throw new Error(`${provider.name} sent no Solana block for ${String(timeoutMs)} ms`);
          }
          stream.send(encodePing(KEEP_ALIVE_ID));
        } else if (update.oneofKind === 'pong') {
          filterUpdates.acknowledge(update.pong.id, assembler.highestSlot);
        } else if (update.oneofKind === 'transaction') {
          assembler.add(update.transaction.slot, toYellowstoneTransaction(update.transaction));
        } else if (update.oneofKind === 'blockMeta') {
          await refreshAccounts();
          const filterIsBehind = filterUpdates.finishBlock(update.blockMeta.slot);
          const block = assembler.finish(update.blockMeta);
          if (block !== null) await onBlock({ ...block, filterIsBehind });
          lastBlockAt = Date.now();
        }
      },
    });
    stream.send(request);
    const filterUpdates = new FilterUpdates(stream, accounts, request.length);
    try {
      await stream.done;
      return 'ended';
    } catch (err) {
      const refused =
        fromSlot !== undefined && !assembler.hasStarted && err instanceof GrpcStatusError;
      if (refused) return 'refused';
      throw err;
    } finally {
      filterUpdates.stop();
    }
  }
}

/** Collects the transactions of each slot until its block header, which has to come after them. */
class BlockAssembler {
  private readonly transactions = new Map<bigint, YellowstoneTransaction[]>();
  private lastSlot: bigint | undefined;
  private highestSeen = 0n;

  constructor(private readonly resumedFrom: bigint | undefined) {}

  get hasStarted(): boolean {
    return this.lastSlot !== undefined;
  }

  /** Of the blocks that anything arrived for, finished or not. */
  get highestSlot(): bigint {
    return this.highestSeen;
  }

  add(slot: bigint, transaction: YellowstoneTransaction): void {
    if (this.lastSlot !== undefined && slot <= this.lastSlot) {
      throw new Error(`Solana transaction ${transaction.signature} came after its block`);
    }
    this.sawSlot(slot);
    const collected = this.transactions.get(slot);
    if (collected === undefined) this.transactions.set(slot, [transaction]);
    else collected.push(transaction);
  }

  /**
   * Returns `null` for a block the caller has, and for the first one of a stream, which it may have
   * joined halfway. A provider that resumes sends the block it resumes from first.
   */
  finish(meta: BlockMetaMessage): Omit<YellowstoneBlock, 'filterIsBehind'> | null {
    if (meta.parentSlot >= meta.slot) {
      throw new Error(`Solana block ${String(meta.slot)} names a parent that is not before it`);
    }
    if (this.lastSlot !== undefined && meta.slot <= this.lastSlot) {
      throw new Error(`Solana block ${String(meta.slot)} came after ${String(this.lastSlot)}`);
    }
    if (meta.blockTime === undefined) {
      throw new Error(`Solana block ${String(meta.slot)} came without its time`);
    }
    this.sawSlot(meta.slot);
    const isNew = this.resumedFrom === undefined || meta.slot > this.resumedFrom;
    const isWanted = this.hasStarted && isNew;
    const transactions = this.transactions.get(meta.slot) ?? [];
    this.lastSlot = meta.slot;
    for (const slot of this.transactions.keys()) {
      if (slot <= meta.slot) this.transactions.delete(slot);
    }
    if (!isWanted) return null;

    return {
      slot: meta.slot,
      blockhash: meta.blockhash,
      parentSlot: meta.parentSlot,
      parentBlockhash: meta.parentBlockhash,
      time: new Date(Number(meta.blockTime.timestamp) * 1_000),
      transactions,
    };
  }

  private sawSlot(slot: bigint): void {
    if (slot > this.highestSeen) this.highestSeen = slot;
  }
}

/**
 * Sends the filter again after accounts are added. The provider handles messages in order, so its
 * answer to the ping sent along tells that it uses the new filter, from the next block on.
 */
class FilterUpdates {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private lastPingId = KEEP_ALIVE_ID;
  private isWaiting = false;
  private isBehind = false;
  private behindThrough = 0n;
  private sentAt = performance.now();

  constructor(
    private readonly stream: GrpcStream,
    private readonly accounts: AccountFilter,
    private sentBytes: number,
  ) {
    this.unsubscribe = accounts.onChange(() => {
      this.isWaiting = true;
      this.isBehind = true;
      this.timer ??= setTimeout(() => {
        this.send();
      }, this.untilNextUpdateMs());
    });
  }

  /** Blocks up to `highestSlot` may hold transactions picked before the answer. */
  acknowledge(pingId: number, highestSlot: bigint): void {
    if (!this.isWaiting || pingId !== this.lastPingId || this.timer !== undefined) return;
    this.isWaiting = false;
    this.behindThrough = highestSlot;
  }

  /** Tells whether the provider may have picked transactions of the block with an old filter. */
  finishBlock(slot: bigint): boolean {
    const wasBehind = this.isBehind || slot <= this.behindThrough;
    this.isBehind = this.isWaiting;
    return wasBehind;
  }

  stop(): void {
    clearTimeout(this.timer);
    this.unsubscribe();
  }

  /** The last update may still be on its way. */
  private untilNextUpdateMs(): number {
    const arrivesAt = this.sentAt + this.sentBytes / UPLOAD_BYTES_PER_MS;
    return Math.max(MIN_UPDATE_DELAY_MS, arrivesAt - performance.now());
  }

  private send(): void {
    this.timer = undefined;
    const request = encodeRequest(this.accounts, undefined);
    this.sentBytes = request.length;
    this.sentAt = performance.now();
    this.lastPingId += 1;
    this.stream.send(request);
    this.stream.send(encodePing(this.lastPingId));
  }
}

function encodePing(id: number): Uint8Array {
  return SubscribeRequest.toBinary({ transactions: {}, blocksMeta: {}, ping: { id } });
}

function encodeRequest(accounts: AccountFilter, fromSlot: bigint | undefined): Uint8Array {
  const transactions: SubscribeRequestMessage['transactions'] = {};
  accounts.toMessages().forEach((filter, table) => {
    transactions[`deposits${String(table)}`] = {
      vote: false,
      failed: false,
      cuckooAccountInclude: filter,
      heliusCuckooAccountInclude: filter,
      tokenAccounts: TOKEN_ACCOUNTS_BALANCE_CHANGED,
    };
  });
  return SubscribeRequest.toBinary({
    transactions,
    blocksMeta: { blocks: {} },
    commitment: COMMITMENT_CONFIRMED,
    ...(fromSlot !== undefined ? { fromSlot } : {}),
  });
}
