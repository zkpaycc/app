import type { GrpcTypes } from '@mysten/sui/grpc';
import type { ProviderEntry } from '../rpc-config.js';
import {
  checkpointPartyCoinDeltas,
  subtractPartyCoinDeltas,
  transactionPartyCoinDeltas,
} from './sui-party.js';

/** Read from a transaction alike, in its checkpoint or alone. */
const EXECUTION_FIELDS = [
  'digest',
  'transaction.sender',
  'transaction.kind',
  'effects.status',
  'balance_changes',
  'events.events.event_type',
  'events.events.contents',
];

export const CHECKPOINT_FIELDS = [
  'sequence_number',
  'digest',
  'summary.previous_digest',
  'summary.timestamp',
  ...EXECUTION_FIELDS.map((field) => `transactions.${field}`),
  'objects.objects.owner',
  'objects.objects.object_type',
  'objects.objects.balance',
  'objects.objects.previous_transaction',
];

export const TRANSACTION_FIELDS = [
  ...EXECUTION_FIELDS,
  'checkpoint',
  'timestamp',
  'effects.changed_objects',
  'objects.objects.object_id',
  'objects.objects.version',
  'objects.objects.object_type',
  'objects.objects.balance',
];

type Timestamp = NonNullable<GrpcTypes.GetServiceInfoResponse['timestamp']>;

export interface SuiBalanceChange {
  readonly address: string;
  readonly coinType: string;
  readonly amount: bigint;
}

export interface SuiEvent {
  readonly type: string;
  /** In BCS. */
  readonly contents: Uint8Array;
}

export interface SuiTransaction {
  readonly digest: string;
  readonly sender: string;
  readonly balanceChanges: readonly SuiBalanceChange[];
  readonly events: readonly SuiEvent[];
}

export interface SuiMoveCall {
  /** Such as `0x2::coin::send_funds`, with the address in full. */
  readonly target: string;
  readonly typeArguments: readonly string[];
  readonly inputs: readonly (GrpcTypes.Input | undefined)[];
}

export interface SuiDeniedTransaction {
  readonly digest: string;
  readonly sender: string;
  readonly coinType: string;
  readonly deniedAddress: string | undefined;
  readonly calls: readonly SuiMoveCall[];
}

export interface SuiExecutions {
  readonly sequenceNumber: bigint;
  readonly time: Date;
  readonly successful: readonly SuiTransaction[];
  /** Transactions that failed for any other reason are left out. */
  readonly denied: readonly SuiDeniedTransaction[];
}

export interface SuiTransactionView {
  readonly newestCheckpoint: bigint;
  /** `null` when no checkpoint holds the transaction. */
  readonly execution: SuiExecutions | null;
}

export interface SuiCheckpoint extends SuiExecutions {
  readonly providerName: string;
  readonly digest: string;
  readonly previousDigest: string;
}

export function toSuiCheckpoint(
  checkpoint: GrpcTypes.Checkpoint,
  { name }: ProviderEntry,
): SuiCheckpoint {
  const { sequenceNumber, digest, summary, transactions } = checkpoint;
  const partyByTx = checkpointPartyCoinDeltas(checkpoint);
  return {
    providerName: name,
    sequenceNumber: need(sequenceNumber, 'its number'),
    digest: need(digest, 'its digest'),
    previousDigest: need(summary?.previousDigest, 'the digest of the one before'),
    time: toDate(need(summary?.timestamp, 'its time')),
    ...sortByOutcome(transactions, (tx) =>
      partyByTx.get(need(tx.digest, 'the digest of a transaction')),
    ),
  };
}

/** `null` until a checkpoint holds the transaction. */
export function toSuiExecution(tx: GrpcTypes.ExecutedTransaction): SuiExecutions | null {
  const { checkpoint: sequenceNumber, timestamp } = tx;
  if (sequenceNumber === undefined) return null;
  return {
    sequenceNumber,
    time: toDate(need(timestamp, 'the time of a transaction')),
    ...sortByOutcome([tx], transactionPartyCoinDeltas),
  };
}

function sortByOutcome(
  transactions: readonly GrpcTypes.ExecutedTransaction[],
  partyDeltasOf: (tx: GrpcTypes.ExecutedTransaction) => ReadonlyMap<string, bigint> | undefined,
): Pick<SuiExecutions, 'successful' | 'denied'> {
  const isSuccessful = ({ effects }: GrpcTypes.ExecutedTransaction): boolean =>
    need(effects?.status?.success, 'the outcome of a transaction');
  return {
    successful: transactions.filter(isSuccessful).map((tx) => toTransaction(tx, partyDeltasOf(tx))),
    denied: transactions.filter((tx) => !isSuccessful(tx)).flatMap(toDeniedTransaction),
  };
}

function toTransaction(
  tx: GrpcTypes.ExecutedTransaction,
  partyDeltas: ReadonlyMap<string, bigint> | undefined,
): SuiTransaction {
  const balanceChanges = tx.balanceChanges.map(({ address, coinType, amount }) => ({
    address: need(address, 'the owner of a balance change'),
    coinType: need(coinType, 'the coin of a balance change'),
    amount: BigInt(need(amount, 'the amount of a balance change')),
  }));
  return {
    ...identify(tx),
    balanceChanges: subtractPartyCoinDeltas(balanceChanges, partyDeltas),
    events: (tx.events?.events ?? []).map(({ eventType, contents }) => ({
      type: need(eventType, 'the type of an event'),
      contents: need(contents?.value, 'the contents of an event'),
    })),
  };
}

function toDeniedTransaction(tx: GrpcTypes.ExecutedTransaction): SuiDeniedTransaction[] {
  const details = tx.effects?.status?.error?.errorDetails;
  if (details?.oneofKind !== 'coinDenyListError') return [];
  const { address, coinType } = details.coinDenyListError;
  return [
    {
      ...identify(tx),
      coinType: need(coinType, 'the coin of a denied transaction'),
      deniedAddress: address,
      calls: listMoveCalls(tx),
    },
  ];
}

function identify({
  digest,
  transaction,
}: GrpcTypes.ExecutedTransaction): Pick<SuiTransaction, 'digest' | 'sender'> {
  return {
    digest: need(digest, 'the digest of a transaction'),
    sender: need(transaction?.sender, 'the sender of a transaction'),
  };
}

function listMoveCalls({ transaction }: GrpcTypes.ExecutedTransaction): SuiMoveCall[] {
  const kind = need(transaction?.kind, 'the commands of a transaction').data;
  if (kind.oneofKind !== 'programmableTransaction') return [];
  const { inputs, commands } = kind.programmableTransaction;
  return commands.flatMap(({ command }) => {
    if (command.oneofKind !== 'moveCall') return [];
    const { package: packageId, module, function: name, typeArguments } = command.moveCall;
    return [
      {
        target: [packageId, module, name].join('::'),
        typeArguments,
        inputs: command.moveCall.arguments.map(({ input }) =>
          input === undefined ? undefined : inputs[input],
        ),
      },
    ];
  });
}

export function toDate({ seconds, nanos }: Timestamp): Date {
  return new Date(Number(seconds) * 1_000 + Math.floor(nanos / 1_000_000));
}

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The Sui checkpoint came without ${what}`);
  return value;
}
