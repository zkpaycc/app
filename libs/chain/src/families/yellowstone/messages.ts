import { LongType, MessageType, RepeatType, ScalarType, type IMessageType } from '@protobuf-ts/runtime';

/**
 * The parts that we use of `geyser.proto` and `solana-storage.proto`:
 * https://github.com/rpcpool/yellowstone-grpc/tree/master/yellowstone-grpc-proto/proto
 */

export const COMMITMENT_CONFIRMED = 1;
/** Also match a transaction by the owner of any token account whose balance it changed. */
export const TOKEN_ACCOUNTS_BALANCE_CHANGED = 1;

export interface CuckooFilterMessage {
  data: Uint8Array;
  bucketCount: number;
  entriesPerBucket: number;
  fingerprintBits: number;
  hashSeed: bigint;
}

export interface TransactionFilterMessage {
  vote?: boolean;
  failed?: boolean;
  cuckooAccountInclude?: CuckooFilterMessage;
  /** Helius reads the filter from its own field and sends every transaction without it. */
  heliusCuckooAccountInclude?: CuckooFilterMessage;
  tokenAccounts?: number;
}

export interface SubscribeRequestMessage {
  transactions: Record<string, TransactionFilterMessage>;
  blocksMeta: Record<string, object>;
  commitment?: number;
  ping?: { id: number };
  fromSlot?: bigint;
}

export interface InstructionMessage {
  programIdIndex: number;
  accounts: Uint8Array;
  data: Uint8Array;
  stackHeight?: number;
}

export interface TokenBalanceMessage {
  accountIndex: number;
  mint: string;
  uiTokenAmount?: { amount: string };
  owner: string;
  programId: string;
}

export interface TransactionMetaMessage {
  err?: object;
  preBalances: bigint[];
  postBalances: bigint[];
  innerInstructions: { index: number; instructions: InstructionMessage[] }[];
  innerInstructionsNone: boolean;
  logMessages: string[];
  preTokenBalances: TokenBalanceMessage[];
  postTokenBalances: TokenBalanceMessage[];
  loadedWritableAddresses: Uint8Array[];
  loadedReadonlyAddresses: Uint8Array[];
}

export interface TransactionBodyMessage {
  accountKeys: Uint8Array[];
  instructions: InstructionMessage[];
}

export interface TransactionInfoMessage {
  signature: Uint8Array;
  transaction?: { message?: TransactionBodyMessage };
  meta?: TransactionMetaMessage;
}

export interface TransactionUpdateMessage {
  transaction?: TransactionInfoMessage;
  slot: bigint;
}

export interface BlockMetaMessage {
  slot: bigint;
  blockhash: string;
  blockTime?: { timestamp: bigint };
  parentSlot: bigint;
  parentBlockhash: string;
}

export interface SubscribeUpdateMessage {
  update:
    | { oneofKind: 'transaction'; transaction: TransactionUpdateMessage }
    | { oneofKind: 'ping'; ping: object }
    | { oneofKind: 'pong'; pong: { id: number } }
    | { oneofKind: 'blockMeta'; blockMeta: BlockMetaMessage }
    | { oneofKind: undefined };
}

const { BOOL, BYTES, INT32, INT64, STRING, UINT32, UINT64 } = ScalarType;
const { PACKED, UNPACKED } = RepeatType;

const Empty = new MessageType<object>('Empty', []);

const CuckooFilter = new MessageType<CuckooFilterMessage>('CuckooFilter', [
  { no: 1, name: 'data', kind: 'scalar', T: BYTES },
  { no: 2, name: 'bucket_count', kind: 'scalar', T: UINT32 },
  { no: 3, name: 'entries_per_bucket', kind: 'scalar', T: UINT32 },
  { no: 4, name: 'fingerprint_bits', kind: 'scalar', T: UINT32 },
  { no: 5, name: 'hash_seed', kind: 'scalar', T: UINT64, L: LongType.BIGINT },
]);

const TransactionFilter = new MessageType<TransactionFilterMessage>('TransactionFilter', [
  { no: 1, name: 'vote', kind: 'scalar', T: BOOL, opt: true },
  { no: 2, name: 'failed', kind: 'scalar', T: BOOL, opt: true },
  { no: 7, name: 'cuckoo_account_include', kind: 'message', T: () => CuckooFilter },
  { no: 30, name: 'token_accounts', kind: 'scalar', T: INT32, opt: true },
  { no: 31, name: 'helius_cuckoo_account_include', kind: 'message', T: () => CuckooFilter },
]);

const Ping = new MessageType<{ id: number }>('Ping', [
  { no: 1, name: 'id', kind: 'scalar', T: INT32 },
]);

export const SubscribeRequest: IMessageType<SubscribeRequestMessage> = new MessageType(
  'SubscribeRequest',
  [
    {
      no: 3,
      name: 'transactions',
      kind: 'map',
      K: STRING,
      V: { kind: 'message', T: () => TransactionFilter },
    },
    { no: 5, name: 'blocks_meta', kind: 'map', K: STRING, V: { kind: 'message', T: () => Empty } },
    { no: 6, name: 'commitment', kind: 'scalar', T: INT32, opt: true },
    { no: 9, name: 'ping', kind: 'message', T: () => Ping },
    { no: 11, name: 'from_slot', kind: 'scalar', T: UINT64, L: LongType.BIGINT, opt: true },
  ],
);

const Instruction = new MessageType<InstructionMessage>('Instruction', [
  { no: 1, name: 'program_id_index', kind: 'scalar', T: UINT32 },
  { no: 2, name: 'accounts', kind: 'scalar', T: BYTES },
  { no: 3, name: 'data', kind: 'scalar', T: BYTES },
  { no: 4, name: 'stack_height', kind: 'scalar', T: UINT32, opt: true },
]);

const InnerInstructions = new MessageType<TransactionMetaMessage['innerInstructions'][number]>(
  'InnerInstructions',
  [
    { no: 1, name: 'index', kind: 'scalar', T: UINT32 },
    { no: 2, name: 'instructions', kind: 'message', T: () => Instruction, repeat: UNPACKED },
  ],
);

const UiTokenAmount = new MessageType<{ amount: string }>('UiTokenAmount', [
  { no: 3, name: 'amount', kind: 'scalar', T: STRING },
]);

const TokenBalance = new MessageType<TokenBalanceMessage>('TokenBalance', [
  { no: 1, name: 'account_index', kind: 'scalar', T: UINT32 },
  { no: 2, name: 'mint', kind: 'scalar', T: STRING },
  { no: 3, name: 'ui_token_amount', kind: 'message', T: () => UiTokenAmount },
  { no: 4, name: 'owner', kind: 'scalar', T: STRING },
  { no: 5, name: 'program_id', kind: 'scalar', T: STRING },
]);

const TransactionMeta = new MessageType<TransactionMetaMessage>('TransactionMeta', [
  { no: 1, name: 'err', kind: 'message', T: () => Empty },
  { no: 3, name: 'pre_balances', kind: 'scalar', T: UINT64, L: LongType.BIGINT, repeat: PACKED },
  { no: 4, name: 'post_balances', kind: 'scalar', T: UINT64, L: LongType.BIGINT, repeat: PACKED },
  {
    no: 5,
    name: 'inner_instructions',
    kind: 'message',
    T: () => InnerInstructions,
    repeat: UNPACKED,
  },
  { no: 6, name: 'log_messages', kind: 'scalar', T: STRING, repeat: UNPACKED },
  { no: 7, name: 'pre_token_balances', kind: 'message', T: () => TokenBalance, repeat: UNPACKED },
  { no: 8, name: 'post_token_balances', kind: 'message', T: () => TokenBalance, repeat: UNPACKED },
  { no: 10, name: 'inner_instructions_none', kind: 'scalar', T: BOOL },
  { no: 12, name: 'loaded_writable_addresses', kind: 'scalar', T: BYTES, repeat: UNPACKED },
  { no: 13, name: 'loaded_readonly_addresses', kind: 'scalar', T: BYTES, repeat: UNPACKED },
]);

const Message = new MessageType<TransactionBodyMessage>('Message', [
  { no: 2, name: 'account_keys', kind: 'scalar', T: BYTES, repeat: UNPACKED },
  { no: 4, name: 'instructions', kind: 'message', T: () => Instruction, repeat: UNPACKED },
]);

const Transaction = new MessageType<NonNullable<TransactionInfoMessage['transaction']>>(
  'Transaction',
  [{ no: 2, name: 'message', kind: 'message', T: () => Message }],
);

const TransactionInfo = new MessageType<TransactionInfoMessage>('TransactionInfo', [
  { no: 1, name: 'signature', kind: 'scalar', T: BYTES },
  { no: 3, name: 'transaction', kind: 'message', T: () => Transaction },
  { no: 4, name: 'meta', kind: 'message', T: () => TransactionMeta },
]);

const TransactionUpdate = new MessageType<TransactionUpdateMessage>('TransactionUpdate', [
  { no: 1, name: 'transaction', kind: 'message', T: () => TransactionInfo },
  { no: 2, name: 'slot', kind: 'scalar', T: UINT64, L: LongType.BIGINT },
]);

const UnixTimestamp = new MessageType<{ timestamp: bigint }>('UnixTimestamp', [
  { no: 1, name: 'timestamp', kind: 'scalar', T: INT64, L: LongType.BIGINT },
]);

const BlockMeta = new MessageType<BlockMetaMessage>('BlockMeta', [
  { no: 1, name: 'slot', kind: 'scalar', T: UINT64, L: LongType.BIGINT },
  { no: 2, name: 'blockhash', kind: 'scalar', T: STRING },
  { no: 4, name: 'block_time', kind: 'message', T: () => UnixTimestamp },
  { no: 6, name: 'parent_slot', kind: 'scalar', T: UINT64, L: LongType.BIGINT },
  { no: 7, name: 'parent_blockhash', kind: 'scalar', T: STRING },
]);

export const SubscribeUpdate: IMessageType<SubscribeUpdateMessage> = new MessageType(
  'SubscribeUpdate',
  [
    { no: 4, name: 'transaction', kind: 'message', T: () => TransactionUpdate, oneof: 'update' },
    { no: 6, name: 'ping', kind: 'message', T: () => Empty, oneof: 'update' },
    { no: 7, name: 'block_meta', kind: 'message', T: () => BlockMeta, oneof: 'update' },
    { no: 9, name: 'pong', kind: 'message', T: () => Ping, oneof: 'update' },
  ],
);
