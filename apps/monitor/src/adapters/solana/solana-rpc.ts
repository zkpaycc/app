import {
  SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
  reachesHeight,
  type RpcMethodClass,
  type RpcProviderPool,
} from '@app/chain';

interface RpcBlockId {
  readonly blockhash: string;
  readonly previousBlockhash: string;
  readonly parentSlot: number;
}

export interface RpcBlock<Transaction> extends RpcBlockId {
  readonly blockTime: number;
  readonly transactions: readonly Transaction[];
}

type RpcAnswer<Transaction> = RpcBlockId & Partial<RpcBlock<Transaction>>;

export interface SolanaReadOptions {
  readonly commitment: 'finalized' | 'confirmed';
  readonly methodClass: RpcMethodClass;
}

const LIVE_READ: SolanaReadOptions = { commitment: 'confirmed', methodClass: 'block' };
const PROOF_READ: SolanaReadOptions = { commitment: 'finalized', methodClass: 'finality' };

const BLOCK_READS = {
  accounts: LIVE_READ,
  full: { commitment: 'confirmed', methodClass: 'fullBlock' },
} as const satisfies Record<string, SolanaReadOptions>;

export class SolanaBlockRpc {
  constructor(private readonly pool: RpcProviderPool) {}

  readSlot({ commitment, methodClass }: SolanaReadOptions, atLeast: bigint): Promise<bigint> {
    return this.pool.jsonRpc(
      'getSlot',
      [{ commitment }],
      { methodClass, ...reachesHeight(atLeast) },
      (slot: number) => BigInt(slot),
    );
  }

  /** A lagging node can answer with an empty list, so it counts only when no other knows more. */
  listSlots(from: bigint, to: bigint, options = LIVE_READ): Promise<readonly bigint[]> {
    const { commitment, methodClass } = options;
    return this.pool.jsonRpc(
      'getBlocks',
      [Number(from), Number(to), { commitment }],
      { methodClass, isInconclusive: (slots) => slots.length === 0 },
      (slots: readonly number[]) => slots.map(BigInt),
    );
  }

  readFinalBlockId(slot: bigint, options: SolanaReadOptions = PROOF_READ): Promise<RpcBlockId> {
    return this.getBlock(slot, 'none', options, (block: RpcBlockId) => block);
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
    { commitment, methodClass }: SolanaReadOptions,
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
          maxSupportedTransactionVersion: SOLANA_MAX_SUPPORTED_TRANSACTION_VERSION,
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
