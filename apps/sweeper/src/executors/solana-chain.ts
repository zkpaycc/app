import { callJsonRpc, type RpcProviderPool } from '@app/chain';
import type { OperatorTxEntity } from '@app/db';
import { getBase64EncodedWireTransaction, type Address, type Blockhash } from '@solana/kit';
import { broadcast, type BroadcastResult } from '../broadcast.js';
import type { SolanaAccount } from './solana-mint.js';
import { accountsOf, type Lifetime, type SweepTransaction } from './solana-transaction.js';

const CONFIRMED = { commitment: 'confirmed' } as const;

interface WithContext<T> {
  readonly value: T;
}

interface SimulationAnswer {
  readonly err: unknown;
  readonly logs: readonly string[] | null;
  readonly unitsConsumed?: number;
  readonly fee?: number | null;
  readonly preBalances?: readonly number[] | null;
  readonly postBalances?: readonly number[] | null;
}

export interface Simulation {
  readonly err: unknown;
  readonly logs: readonly string[];
  readonly units: number;
  readonly feeLamports: bigint;
  readonly lamportChanges: ReadonlyMap<Address, bigint>;
}

export interface SignatureStatus {
  readonly slot: number;
  readonly err: unknown;
  readonly confirmationStatus: 'processed' | 'confirmed' | 'finalized';
}

export class SolanaChain {
  constructor(private readonly pool: RpcProviderPool) {}

  async readFunds(wallet: Address): Promise<bigint> {
    const { value } = await this.call<WithContext<number>>('getBalance', [wallet, CONFIRMED]);
    return BigInt(value);
  }

  async readLifetime(): Promise<Lifetime> {
    const { value } = await this.call<
      WithContext<{ readonly blockhash: Blockhash; readonly lastValidBlockHeight: number }>
    >('getLatestBlockhash', [CONFIRMED]);
    return { ...value, lastValidBlockHeight: BigInt(value.lastValidBlockHeight) };
  }

  /** Takes at most 100 addresses. Accounts that do not exist are left out. */
  async readAccounts(addresses: readonly Address[]): Promise<ReadonlyMap<Address, SolanaAccount>> {
    if (addresses.length === 0) return new Map();
    const { value } = await this.call<
      WithContext<({ readonly owner: string; readonly data: readonly [string, 'base64'] } | null)[]>
    >('getMultipleAccounts', [addresses, { ...CONFIRMED, encoding: 'base64' }]);
    const accounts = value.flatMap((account, index): [Address, SolanaAccount][] => {
      const address = addresses[index];
      if (account === null || address === undefined) return [];
      return [[address, { owner: account.owner, data: Buffer.from(account.data[0], 'base64') }]];
    });
    return new Map(accounts);
  }

  async simulate(transaction: SweepTransaction): Promise<Simulation> {
    const { value } = await this.call<WithContext<SimulationAnswer>>(
      'simulateTransaction',
      [
        getBase64EncodedWireTransaction(transaction),
        { ...CONFIRMED, encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true },
      ],
      ({ value: answer }) => answer.err !== null || isComplete(answer),
    );
    const { err, logs, unitsConsumed, fee, preBalances, postBalances } = value;
    const lamportChanges = accountsOf(transaction).map((account, index): [Address, bigint] => [
      account,
      BigInt(postBalances?.[index] ?? 0) - BigInt(preBalances?.[index] ?? 0),
    ]);
    return {
      err,
      logs: logs ?? [],
      units: unitsConsumed ?? 0,
      feeLamports: BigInt(fee ?? 0),
      lamportChanges: new Map(lamportChanges),
    };
  }

  /**
   * The height comes first: a transaction that was valid only up to a lower one and has no status
   * afterwards is never mined.
   */
  async readStatuses(signatures: readonly string[]): Promise<{
    readonly height: bigint;
    readonly statuses: ReadonlyMap<string, SignatureStatus>;
  }> {
    const { value } = await this.pool.read(
      'getSignatureStatuses',
      { methodClass: 'transaction', requireTransport: 'json-rpc', rateLimitCost: 2 },
      async (provider, signal) => {
        const height = await callJsonRpc<number>(
          provider,
          'getBlockHeight',
          [{ commitment: 'finalized' }],
          signal,
        );
        const answer = await callJsonRpc<WithContext<(SignatureStatus | null)[]>>(
          provider,
          'getSignatureStatuses',
          [signatures, { searchTransactionHistory: true }],
          signal,
        );
        return { height: BigInt(height), found: answer.value };
      },
    );
    const statuses = value.found.flatMap((status, index): [string, SignatureStatus][] =>
      status === null ? [] : [[signatures[index] ?? '', status]],
    );
    return { height: value.height, statuses: new Map(statuses) };
  }

  /** Blocks take it for about a minute only, so it is not given up when nodes refuse it. */
  async send({ rawTx }: OperatorTxEntity): Promise<BroadcastResult> {
    const params = [
      rawTx.toString('base64'),
      { encoding: 'base64', preflightCommitment: CONFIRMED.commitment },
    ];
    const result = await broadcast(
      this.pool.getProvidersForTransport('json-rpc'),
      (provider, signal) => callJsonRpc(provider, 'sendTransaction', params, signal),
    );
    return result.reception === 'refused' ? { ...result, reception: 'unclear' } : result;
  }

  private async call<T>(
    method: string,
    params: readonly unknown[],
    validate?: (answer: T) => boolean,
  ): Promise<T> {
    const options = { methodClass: 'transaction' } as const;
    return (await this.pool.jsonRpc<T>(method, params, options, validate)).value;
  }
}

function isComplete(answer: SimulationAnswer): boolean {
  const { unitsConsumed, fee, preBalances, postBalances } = answer;
  return [unitsConsumed, fee, preBalances, postBalances].every((part) => part != null);
}
