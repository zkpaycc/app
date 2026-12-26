import { callJsonRpc, type RpcProviderPool } from '@app/chain';
import { cleanForeignText } from '@app/domain';
import {
  getBase64EncodedWireTransaction,
  type Address,
  type Blockhash,
  type BlockhashLifetimeConstraint,
} from '@solana/kit';
import { broadcast, type BroadcastResult } from '../broadcast.js';
import type { SolanaAccount } from './solana-mint.js';
import { accountsOf, type SweepTransaction } from './solana-transaction.js';

const CONFIRMED = { commitment: 'confirmed' } as const;

interface WithContext<T> {
  readonly value: T;
}

type TransactionError = string | object;

interface FailedRun {
  readonly err: TransactionError;
}

interface CompletedRun {
  readonly err: null;
  readonly logs: readonly string[];
  readonly unitsConsumed: number;
  readonly fee: number;
  readonly preBalances: readonly number[];
  readonly postBalances: readonly number[];
}

type Simulation =
  | { readonly error: string }
  | {
      readonly error: null;
      readonly logs: readonly string[];
      readonly units: number;
      readonly feeLamports: bigint;
      readonly lamportChanges: ReadonlyMap<Address, bigint>;
    };

interface AnsweredStatus {
  readonly err: TransactionError | null;
  readonly confirmationStatus: 'processed' | 'confirmed' | 'finalized';
}

export interface SignatureStatus extends Pick<AnsweredStatus, 'confirmationStatus'> {
  readonly error: string | null;
}

export class SolanaChain {
  constructor(private readonly pool: RpcProviderPool) {}

  async readFunds(wallet: Address): Promise<bigint> {
    return BigInt(await this.call<number>('getBalance', [wallet, CONFIRMED]));
  }

  async readLifetime(): Promise<BlockhashLifetimeConstraint> {
    const { blockhash, lastValidBlockHeight } = await this.call<{
      readonly blockhash: Blockhash;
      readonly lastValidBlockHeight: number;
    }>('getLatestBlockhash', [CONFIRMED]);
    return { blockhash, lastValidBlockHeight: BigInt(lastValidBlockHeight) };
  }

  /** Takes at most 100 addresses. */
  async readAccounts(addresses: readonly Address[]): Promise<ReadonlyMap<Address, SolanaAccount>> {
    if (addresses.length === 0) return new Map();
    const accounts = await this.call<
      ({ readonly owner: string; readonly data: readonly [string, 'base64'] } | null)[]
    >('getMultipleAccounts', [addresses, { ...CONFIRMED, encoding: 'base64' }]);
    const decoded = accounts.map(
      (account) =>
        account && { owner: account.owner, data: Buffer.from(account.data[0], 'base64') },
    );
    return byKey(addresses, decoded);
  }

  async simulate(transaction: SweepTransaction): Promise<Simulation> {
    const run = await this.pool.jsonRpc(
      'simulateTransaction',
      [
        getBase64EncodedWireTransaction(transaction),
        { ...CONFIRMED, encoding: 'base64', sigVerify: false, replaceRecentBlockhash: true },
      ],
      { methodClass: 'simulation' },
      ({ value }: WithContext<FailedRun | CompletedRun>) => {
        assertConclusive(value);
        return value;
      },
    );
    if (run.err !== null) return { error: describeError(run.err) };
    const { logs, unitsConsumed, fee, preBalances, postBalances } = run;
    const lamportChanges = accountsOf(transaction).map((account, index): [Address, bigint] => [
      account,
      BigInt(postBalances[index] ?? 0) - BigInt(preBalances[index] ?? 0),
    ]);
    return {
      error: null,
      logs,
      units: unitsConsumed,
      feeLamports: BigInt(fee),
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
    const { height, found } = await this.pool.read(
      'getSignatureStatuses',
      { methodClass: 'transaction', requireTransport: 'json-rpc', rateLimitCost: 2 },
      async (provider, signal) => {
        const height = await callJsonRpc<number>(
          provider,
          'getBlockHeight',
          [{ commitment: 'finalized' }],
          signal,
        );
        const { value } = await callJsonRpc<WithContext<(AnsweredStatus | null)[]>>(
          provider,
          'getSignatureStatuses',
          [signatures, { searchTransactionHistory: true }],
          signal,
        );
        return { height: BigInt(height), found: value.map((status) => status && toStatus(status)) };
      },
    );
    return { height, statuses: byKey(signatures, found) };
  }

  send(rawTx: Buffer): Promise<BroadcastResult> {
    const params = [
      rawTx.toString('base64'),
      { encoding: 'base64', preflightCommitment: CONFIRMED.commitment },
    ];
    return broadcast(this.pool.getProvidersForTransport('json-rpc'), (provider, signal) =>
      callJsonRpc(provider, 'sendTransaction', params, signal),
    );
  }

  private call<T>(method: string, params: readonly unknown[]): Promise<T> {
    return this.pool.jsonRpc(
      method,
      params,
      { methodClass: 'transaction' },
      ({ value }: WithContext<T>) => value,
    );
  }
}

function byKey<Key, Answer>(
  keys: readonly Key[],
  answers: readonly (Answer | null)[],
): ReadonlyMap<Key, Answer> {
  return new Map(
    keys.flatMap((key, index): [Key, Answer][] => {
      const answer = answers[index] ?? null;
      return answer === null ? [] : [[key, answer]];
    }),
  );
}

function toStatus({ err, confirmationStatus }: AnsweredStatus): SignatureStatus {
  return { error: err === null ? null : describeError(err), confirmationStatus };
}

function describeError(err: TransactionError): string {
  return cleanForeignText(JSON.stringify(err));
}

/** Only the error of a program is about the sweep. Any other is about our wallet or the node. */
function assertConclusive(run: FailedRun | CompletedRun): void {
  if (run.err === null) {
    if (!isComplete(run)) throw new Error('The simulation leaves out what the transaction does');
  } else if (typeof run.err === 'string' || !('InstructionError' in run.err)) {
    throw new Error(`The simulation ends with ${describeError(run.err)}`);
  }
}

function isComplete(run: Partial<CompletedRun>): boolean {
  const { logs, unitsConsumed, fee, preBalances, postBalances } = run;
  return [logs, unitsConsumed, fee, preBalances, postBalances].every((part) => part != null);
}
