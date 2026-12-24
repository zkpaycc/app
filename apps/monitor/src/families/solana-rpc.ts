import type { RpcMethodClass, RpcProviderPool } from '@app/chain';

export interface RpcBlock<Transaction = unknown> {
  readonly blockhash: string;
  readonly previousBlockhash: string;
  readonly parentSlot: number;
  readonly blockTime?: number | null;
  readonly transactions?: readonly Transaction[];
}

interface ReadOptions {
  readonly commitment: 'finalized' | 'confirmed';
  readonly methodClass: RpcMethodClass;
}

export const LIVE_READ: ReadOptions = { commitment: 'confirmed', methodClass: 'block' };
/** Proofs have their own circuit breaker, so a node that cannot give one still serves new blocks. */
export const PROOF_READ: ReadOptions = { commitment: 'finalized', methodClass: 'finality' };

/** The JSON-RPC calls about slots and blocks. */
export class SolanaBlockRpc {
  constructor(private readonly pool: RpcProviderPool) {}

  async readSlot(
    { commitment, methodClass }: ReadOptions,
    atLeast: bigint,
  ): Promise<bigint> {
    const { value: slot } = await this.pool.jsonRpc<number>('getSlot', [{ commitment }], {
      methodClass,
      isInconclusive: (answer) => typeof answer === 'number' && answer < atLeast,
    });
    return BigInt(slot);
  }

  /** An empty list can come from a node that lags, so it only counts when no other node knows more. */
  async listSlots(from: bigint, to: bigint, options = LIVE_READ): Promise<readonly bigint[]> {
    const { commitment, methodClass } = options;
    const { value } = await this.pool.jsonRpc<readonly number[]>(
      'getBlocks',
      [Number(from), Number(to), { commitment }],
      { methodClass, isInconclusive: (slots) => Array.isArray(slots) && slots.length === 0 },
      (slots) => Array.isArray(slots),
    );
    return value.map(BigInt);
  }

  async getBlock<Transaction>(
    slot: bigint,
    transactionDetails: 'none' | 'accounts' | 'full',
    { commitment, methodClass } = LIVE_READ,
  ): Promise<RpcBlock<Transaction>> {
    const { value } = await this.pool.jsonRpc<RpcBlock<Transaction>>(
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
      (block: RpcBlock | null) =>
        typeof block?.blockhash === 'string' && BigInt(block.parentSlot) < slot,
    );
    return value;
  }
}
