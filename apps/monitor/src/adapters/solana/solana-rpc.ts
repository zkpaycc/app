import {
  assertKeepsUp,
  callJsonRpc,
  highest,
  reachesHeight,
  type CompanyAnswer,
  type RpcMethodClass,
  type RpcProviderPool,
} from '@app/chain';
import type { FinalSlotRule } from './solana-finality.js';
import type { RpcSolanaTransaction } from './solana-transaction.js';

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

export type RpcLocatedTransaction = RpcSolanaTransaction & {
  readonly slot: number;
  readonly blockTime: number | null;
};

export interface SolanaTransactionView {
  readonly finalSlot: bigint;
  readonly transaction: RpcLocatedTransaction | null;
}

interface RpcClockAccount {
  readonly value: {
    readonly data: {
      readonly parsed: {
        readonly info: { readonly slot: number; readonly unixTimestamp: number };
      };
    };
  };
}

const CLOCK_ACCOUNT = 'SysvarC1ock11111111111111111111111111111111';

const COMMITMENT = 'confirmed';

export const MAX_TRANSACTION_VERSION = 1;

const METHOD_CLASSES = {
  accounts: 'block',
  full: 'fullBlock',
} as const satisfies Record<string, RpcMethodClass>;

export class SolanaBlockRpc {
  constructor(private readonly pool: RpcProviderPool) {}

  readTip(atLeast: bigint): Promise<bigint> {
    return this.pool.jsonRpc(
      'getSlot',
      [{ commitment: COMMITMENT }],
      { methodClass: 'head', ...reachesHeight(atLeast) },
      (slot: number) => BigInt(slot),
    );
  }

  async readFinalSlot({ commitment, depth }: FinalSlotRule): Promise<bigint> {
    const slots = await this.pool.readAll(
      'getSlot',
      { methodClass: 'finality', requireTransport: 'json-rpc' },
      async (provider, signal) =>
        BigInt(await callJsonRpc<number>(provider, 'getSlot', [{ commitment }], signal)),
    );
    return highest(slots) - depth;
  }

  /** A lagging node can answer with an empty list, so it counts only when no other knows more. */
  listSlots(from: bigint, to: bigint): Promise<readonly bigint[]> {
    return this.pool.jsonRpc(
      'getBlocks',
      [Number(from), Number(to), { commitment: COMMITMENT }],
      { methodClass: 'block', isInconclusive: (slots) => slots.length === 0 },
      (slots: readonly number[]) => slots.map(BigInt),
    );
  }

  /**
   * One provider answers both, for the transaction and for what is final. They are two requests, as
   * some providers refuse every batch.
   */
  viewTransaction<T>(
    signature: string,
    { commitment, depth }: FinalSlotRule,
    besides: string | undefined,
    parse: (view: SolanaTransactionView) => T,
  ): AsyncIterable<CompanyAnswer<T>> {
    const transactionConfig = {
      commitment: COMMITMENT,
      encoding: 'json',
      maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
    };
    const clockConfig = { commitment, encoding: 'jsonParsed' };
    return this.pool.readEach(
      'getTransaction',
      {
        methodClass: 'transaction',
        requireTransport: 'json-rpc',
        rateLimitCost: 2,
        besides,
      },
      async (provider, signal) => {
        const ask = <Answer>(method: string, ...params: readonly unknown[]): Promise<Answer> =>
          callJsonRpc<Answer>(provider, method, params, signal);
        const [transaction, { value }] = await Promise.all([
          ask<RpcLocatedTransaction | null>('getTransaction', signature, transactionConfig),
          ask<RpcClockAccount>('getAccountInfo', CLOCK_ACCOUNT, clockConfig),
        ]);
        const { slot, unixTimestamp } = value.data.parsed.info;
        assertKeepsUp(new Date(unixTimestamp * 1_000));
        return parse({ finalSlot: BigInt(slot) - depth, transaction });
      },
    );
  }

  readBlock<Transaction, T>(
    slot: bigint,
    transactionDetails: keyof typeof METHOD_CLASSES,
    parse: (block: RpcBlock<Transaction>, providerName: string) => T,
  ): Promise<T> {
    return this.pool.jsonRpc(
      'getBlock',
      [
        Number(slot),
        {
          commitment: COMMITMENT,
          encoding: 'json',
          transactionDetails,
          rewards: false,
          maxSupportedTransactionVersion: MAX_TRANSACTION_VERSION,
        },
      ],
      { methodClass: METHOD_CLASSES[transactionDetails] },
      (block: RpcAnswer<Transaction> | null, { name }) => {
        if (block === null) throw new Error(`The node lacks block ${slot.toString(10)}`);
        const { blockTime, transactions, ...id } = block;
        if (id.parentSlot >= slot) {
          throw new Error(`Block ${slot.toString(10)} names ${String(id.parentSlot)} as its parent`);
        }
        if (!blockTime || !transactions) {
          throw new Error(`Block ${slot.toString(10)} came without its time or transactions`);
        }
        return parse({ ...id, blockTime, transactions }, name);
      },
    );
  }
}
