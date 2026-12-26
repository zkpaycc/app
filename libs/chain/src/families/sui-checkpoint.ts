import type { GrpcTypes } from '@mysten/sui/grpc';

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
  /** They cover coin objects and address balances alike. */
  readonly balanceChanges: readonly SuiBalanceChange[];
  readonly events: readonly SuiEvent[];
}

export interface SuiMoveCall {
  /** Such as `0x2::coin::send_funds`, with the address in full. */
  readonly target: string;
  readonly typeArguments: readonly string[];
  /** `undefined` for what another call returned. */
  readonly inputs: readonly (GrpcTypes.Input | undefined)[];
}

/** It failed because the issuer of a coin has blocked an address, or the coin for everybody. */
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

/** Refuses a checkpoint that lacks anything a payment or a sweep is read from. */
export function toSuiCheckpoint({
  sequenceNumber,
  digest,
  summary,
  transactions,
}: GrpcTypes.Checkpoint): SuiCheckpoint {
  const { seconds, nanos } = need(summary?.timestamp, 'its time');
  const isSuccessful = (tx: GrpcTypes.ExecutedTransaction): boolean =>
    need(tx.effects?.status?.success, 'the outcome of a transaction');
  return {
    sequenceNumber: need(sequenceNumber, 'its number'),
    digest: need(digest, 'its digest'),
    previousDigest: need(summary?.previousDigest, 'the digest of the one before'),
    time: new Date(Number(seconds) * 1_000 + Math.floor(nanos / 1_000_000)),
    successful: transactions.filter(isSuccessful).map(toTransaction),
    denied: transactions.filter((tx) => !isSuccessful(tx)).flatMap(toDeniedTransaction),
  };
}

function toTransaction(tx: GrpcTypes.ExecutedTransaction): SuiTransaction {
  return {
    ...identify(tx),
    balanceChanges: tx.balanceChanges.map(({ address, coinType, amount }) => ({
      address: need(address, 'the owner of a balance change'),
      coinType: need(coinType, 'the coin of a balance change'),
      amount: BigInt(need(amount, 'the amount of a balance change')),
    })),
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
