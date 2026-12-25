import { reachesHeight, type RpcMethodClass, type RpcProviderPool } from '@app/chain';

interface RpcBlockId {
  readonly blockhash: string;
  readonly previousBlockhash: string;
  readonly parentSlot: number;
}

export interface RpcBlock<Transaction> extends RpcBlockId {
  /** In seconds since 1970. */
  readonly blockTime: number;
  readonly transactions: readonly Transaction[];
}

type RpcAnswer<Transaction> = RpcBlockId & Partial<RpcBlock<Transaction>>;

interface ReadOptions {
  readonly commitment: 'finalized' | 'confirmed';
  readonly methodClass: RpcMethodClass;
}

const LIVE_READ: ReadOptions = { commitment: 'confirmed', methodClass: 'block' };
/** Proofs have their own circuit breaker, so a node that cannot give one still serves new blocks. */
export const PROOF_READ: ReadOptions = { commitment: 'finalized', methodClass: 'finality' };

const BLOCK_READS = {
  accounts: LIVE_READ,
  full: { commitment: 'confirmed', methodClass: 'fullBlock' },
} as const satisfies Record<string, ReadOptions>;

/** The JSON-RPC calls about slots and blocks. */
export class SolanaBlockRpc {
  constructor(private readonly pool: RpcProviderPool) {}

  readSlot({ commitment, methodClass }: ReadOptions, atLeast: bigint): Promise<bigint> {
    return this.pool.jsonRpc(
      'getSlot',
      [{ commitment }],
      { methodClass, ...reachesHeight(atLeast) },
      (slot: number) => BigInt(slot),
    );
  }

  /** An empty list can come from a node that lags, so it only counts when no other node knows more. */
  listSlots(from: bigint, to: bigint, options = LIVE_READ): Promise<readonly bigint[]> {
    const { commitment, methodClass } = options;
    return this.pool.jsonRpc(
      'getBlocks',
      [Number(from), Number(to), { commitment }],
      { methodClass, isInconclusive: (slots) => slots.length === 0 },
      (slots: readonly number[]) => slots.map(BigInt),
    );
  }

  /** The block's place in the chain. A node only answers this for a slot that is final to itself. */
  readFinalBlockId(slot: bigint): Promise<RpcBlockId> {
    return this.getBlock(slot, 'none', PROOF_READ, (block: RpcBlockId) => block);
  }

  readBlock<Transaction, T>(
    slot: bigint,
    transactionDetails: keyof typeof BLOCK_READS,
    parse: (block: RpcBlock<Transaction>) => T,
  ): Promise<T> {
    return this.getBlock(
      slot,
      transactionDetails,
      BLOCK_READS[transactionDetails],
      ({ blockTime, transactions, ...id }: RpcAnswer<Transaction>) => {
        if (!blockTime || !transactions) {
          throw new Error(`Block ${slot.toString(10)} came without its time or transactions`);
        }
        return parse({ ...id, blockTime, transactions });
      },
    );
  }

  private getBlock<Transaction, T>(
    slot: bigint,
    transactionDetails: string,
    { commitment, methodClass }: ReadOptions,
    parse: (block: RpcAnswer<Transaction>) => T,
  ): Promise<T> {
    return this.pool.jsonRpc(
      'getBlock',
      [
        Number(slot),
        {
          commitment,
          encoding: 'json',
          transactionDetails,
          rewards: false,
          maxSupportedTransactionVersion: 1,
        },
      ],
      { methodClass },
      (block: RpcAnswer<Transaction> | null) => {
        if (block === null) throw new Error(`The node lacks block ${slot.toString(10)}`);
        const { parentSlot } = block;
        if (parentSlot < slot) return parse(block);
        throw new Error(`Block ${slot.toString(10)} names ${String(parentSlot)} as its parent`);
      },
    );
  }
}
