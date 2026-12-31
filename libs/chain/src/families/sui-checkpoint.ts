import type { GrpcTypes } from '@mysten/sui/grpc';
import { checkpointPartyCoinDeltas, subtractPartyCoinDeltas } from './sui-party.js';

export const DIGEST_FIELDS = ['sequence_number', 'digest'];

export const CHECKPOINT_FIELDS = [
  'sequence_number',
  'digest',
  'summary.previous_digest',
  'summary.timestamp',
  'transactions.digest',
  'transactions.transaction.sender',
  'transactions.transaction.kind',
  'transactions.effects.status',
  'transactions.balance_changes',
  'transactions.events.events.event_type',
  'transactions.events.events.contents',
  'objects.objects.owner',
  'objects.objects.object_type',
  'objects.objects.balance',
  'objects.objects.previous_transaction',
];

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

export interface SuiCheckpoint {
  readonly sequenceNumber: bigint;
  readonly digest: string;
  readonly previousDigest: string;
  readonly time: Date;
  readonly successful: readonly SuiTransaction[];
  /** Transactions that failed for any other reason are left out. */
  readonly denied: readonly SuiDeniedTransaction[];
}

export function toSuiDigest({ digest }: GrpcTypes.Checkpoint): string {
  return need(digest, 'its digest');
}

export function toSuiCheckpoint(checkpoint: GrpcTypes.Checkpoint): SuiCheckpoint {
  const { sequenceNumber, digest, summary, transactions } = checkpoint;
  const { seconds, nanos } = need(summary?.timestamp, 'its time');
  const partyByTx = checkpointPartyCoinDeltas(checkpoint);
  const isSuccessful = (tx: GrpcTypes.ExecutedTransaction): boolean =>
    need(tx.effects?.status?.success, 'the outcome of a transaction');
  return {
    sequenceNumber: need(sequenceNumber, 'its number'),
    digest: need(digest, 'its digest'),
    previousDigest: need(summary?.previousDigest, 'the digest of the one before'),
    time: new Date(Number(seconds) * 1_000 + Math.floor(nanos / 1_000_000)),
    successful: transactions
      .filter(isSuccessful)
      .map((tx) => toTransaction(tx, partyByTx.get(need(tx.digest, 'the digest of a transaction')))),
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

function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`The Sui checkpoint came without ${what}`);
  return value;
}
