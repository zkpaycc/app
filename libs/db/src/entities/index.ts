import type { DestinationChange, EventData } from '@app/domain';
import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn, VirtualColumn } from 'typeorm';

export type { DestinationChange };

export type FastReturnMode = 'off' | 'stablecoins_up_to' | 'always';
export type ReturnOnMode = 'detected' | 'confirmed';

@Entity({ name: 'merchants' })
export class MerchantEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'display_name', type: 'text', nullable: true })
  displayName!: string | null;

  @Column({ type: 'text', default: 'active' })
  status!: string;

  @Column({ name: 'tolerance_bps', type: 'integer', default: 0 })
  toleranceBps!: number;

  @Column({ name: 'fast_return_mode', type: 'text', default: 'stablecoins_up_to' })
  fastReturnMode!: FastReturnMode;

  @Column({ name: 'fast_return_max_usd_cents', type: 'integer', default: 5_000 })
  fastReturnMaxUsdCents!: number;

  @Column({ name: 'auto_redirect_seconds', type: 'integer', default: 5 })
  autoRedirectSeconds!: number;

  @Column({ name: 'default_redirect_url', type: 'text', nullable: true })
  defaultRedirectUrl!: string | null;

  @Column({ name: 'default_cancel_url', type: 'text', nullable: true })
  defaultCancelUrl!: string | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'merchant_wallets' })
export class MerchantWalletEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ type: 'text' })
  family!: string;

  @Column({ type: 'text' })
  address!: string;

  @Column({ name: 'verified_chain', type: 'text', nullable: true })
  verifiedChain!: string | null;

  @Column({ type: 'text' })
  role!: string;

  @Column({ name: 'link_signature', type: 'text', nullable: true })
  linkSignature!: string | null;

  @Column({ name: 'added_action_id', type: 'uuid', nullable: true })
  addedActionId!: string | null;

  @Column({ name: 'joined_action_id', type: 'uuid', nullable: true })
  joinedActionId!: string | null;

  @Column({ name: 'removed_action_id', type: 'uuid', nullable: true })
  removedActionId!: string | null;

  @Column({ name: 'added_at', type: 'timestamptz', default: () => 'now()' })
  addedAt!: Date;

  @Column({ name: 'removed_at', type: 'timestamptz', nullable: true })
  removedAt!: Date | null;
}

@Entity({ name: 'api_keys' })
export class ApiKeyEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ type: 'text', default: 'API Key' })
  name!: string;

  @Column({ type: 'text' })
  prefix!: string;

  @Column({ name: 'secret_hash', type: 'bytea' })
  secretHash!: Buffer;

  @Column({ type: 'text', array: true })
  scopes!: string[];

  @Column({ name: 'test_mode', type: 'boolean' })
  testMode!: boolean;

  @Column({ name: 'created_action_id', type: 'uuid', nullable: true })
  createdActionId!: string | null;

  @Column({ name: 'last_used_at', type: 'timestamptz', nullable: true })
  lastUsedAt!: Date | null;

  @Column({ name: 'revoked_at', type: 'timestamptz', nullable: true })
  revokedAt!: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

@Entity({ name: 'destinations' })
export class DestinationEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ type: 'text' })
  family!: string;

  @Column({ type: 'bytea' })
  destination!: Buffer;

  @Column({ type: 'text' })
  caip10!: string;

  /** `active` takes new payments. Payers of a `retired` one are warned, those of a `replaced` one are not. */
  @Column({ type: 'text' })
  status!: string;

  @Column({ name: 'owner_signature', type: 'text' })
  ownerSignature!: string;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'merchant_actions' })
export class MerchantActionEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ type: 'text' })
  account!: string;

  @Column({ type: 'text' })
  action!: string;

  @Column({ type: 'jsonb' })
  params!: Record<string, unknown>;

  @Column({ name: 'params_hash', type: 'bytea' })
  paramsHash!: Buffer;

  @Column({ type: 'text' })
  origin!: string;

  @Column({ name: 'signed_text', type: 'text' })
  signedText!: string;

  @Column({ type: 'text' })
  signature!: string;

  /** Set when the action changed where new payments go. */
  @Column({ type: 'jsonb', nullable: true })
  change!: DestinationChange | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

@Entity({ name: 'payments' })
export class PaymentEntity {
  @PrimaryColumn({ type: 'bytea' })
  digest!: Buffer;

  @Column({ name: 'id_bytes', type: 'bytea' })
  idBytes!: Buffer;

  @Column({ type: 'smallint', default: 2 })
  format!: number;

  @Column({ type: 'text' })
  family!: string;

  @Column({ type: 'smallint' })
  scheme!: number;

  @Column({ name: 'network_ref', type: 'bytea' })
  networkRef!: Buffer;

  @Column({ type: 'text' })
  network!: string;

  @Column({ type: 'bytea' })
  anchor!: Buffer;

  @Column({ type: 'bytea' })
  destination!: Buffer;

  @Column({ name: 'destination_caip10', type: 'text' })
  destinationCaip10!: string;

  @Column({ type: 'bytea' })
  nonce!: Buffer;

  @Column({ type: 'bytea' })
  terms!: Buffer;

  @Column({ type: 'text' })
  asset!: string;

  @Column({ type: 'numeric', precision: 78, scale: 0, nullable: true })
  amount!: string | null;

  @Column({ name: 'quote_expiry', type: 'timestamptz', nullable: true })
  quoteExpiry!: Date | null;

  @Column({ name: 'deposit_bytes', type: 'bytea' })
  depositBytes!: Buffer;

  @Column({ name: 'deposit_address', type: 'text' })
  depositAddress!: string;

  /**
   * The deposit address as the monitor looks it up: lowercase for case-insensitive families, exact
   * for case-sensitive ones.
   */
  @Column({ name: 'watch_address', type: 'text' })
  watchAddress!: string;

  @Column({ type: 'char', length: 10 })
  ref!: string;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'boolean' })
  livemode!: boolean;

  @Column({ name: 'merchant_id', type: 'uuid', nullable: true })
  merchantId!: string | null;

  @Column({ name: 'registered_via', type: 'text' })
  registeredVia!: string;

  @Column({ name: 'registrant_ip_hash', type: 'bytea', nullable: true })
  registrantIpHash!: Buffer | null;

  @Column({ name: 'tolerance_bps', type: 'integer', default: 0 })
  toleranceBps!: number;

  @Column({ name: 'sweep_threshold', type: 'numeric', precision: 78, scale: 0, default: '0' })
  sweepThreshold!: string;

  @Column({ type: 'text', nullable: true })
  resolution!: string | null;

  @Column({ type: 'jsonb', default: () => `'{}'::jsonb` })
  metadata!: Record<string, string>;

  @Column({ name: 'reference_id', type: 'text', nullable: true })
  referenceId!: string | null;

  @Column({ name: 'redirect_url', type: 'text', nullable: true })
  redirectUrl!: string | null;

  @Column({ name: 'cancel_url', type: 'text', nullable: true })
  cancelUrl!: string | null;

  @Column({ name: 'return_on', type: 'text', default: 'confirmed' })
  returnOn!: ReturnOnMode;

  @Column({ name: 'auto_redirect_seconds', type: 'integer', default: 5 })
  autoRedirectSeconds!: number;

  @Column({ type: 'text', default: 'waiting' })
  status!: string;

  @Column({ name: 'amount_status', type: 'text', default: 'waiting' })
  amountStatus!: string;

  @Column({ name: 'settlement_status', type: 'text', default: 'none' })
  settlementStatus!: string;

  @Column({ type: 'text', array: true, default: () => `'{}'::text[]` })
  exceptions!: string[];

  @Column({ name: 'received_confirmed', type: 'numeric', default: '0' })
  receivedConfirmed!: string;

  /** The part of `receivedConfirmed` from blocks made before the quote ended. */
  @Column({ name: 'received_in_time', type: 'numeric', default: '0' })
  receivedInTime!: string;

  @Column({ name: 'received_pending', type: 'numeric', default: '0' })
  receivedPending!: string;

  /** The time of the block that completed the payment. */
  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt!: Date | null;

  /** When the merchant retired the wallet this payment goes to, unless they use it again. */
  @VirtualColumn({
    type: 'timestamptz',
    query: (payment) => `
      SELECT d.updated_at FROM destinations d
      WHERE d.merchant_id = ${payment}.merchant_id AND d.family = ${payment}.family
        AND d.destination = ${payment}.destination AND d.status = 'retired'`,
  })
  readonly destinationRetiredAt!: Date | null;

  @Column({ name: 'state_version', type: 'integer', default: 0 })
  stateVersion!: number;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

/** Money that reached a deposit (`in`) or left it (`sweep`). It counts once `status` is `confirmed`. */
@Entity({ name: 'transfers' })
export class TransferEntity {
  @PrimaryGeneratedColumn('identity', { type: 'bigint' })
  id!: string;

  @Column({ type: 'text' })
  network!: string;

  @Column({ name: 'tx_hash', type: 'text' })
  txHash!: string;

  @Column({ type: 'text', default: 'in' })
  direction!: 'in' | 'sweep';

  @Column({ type: 'text' })
  source!: string;

  @Column({ name: 'block_number', type: 'numeric', precision: 20, scale: 0 })
  blockNumber!: string;

  @Column({ name: 'block_hash', type: 'text' })
  blockHash!: string;

  @Column({ name: 'block_time', type: 'timestamptz' })
  blockTime!: Date;

  @Column({ name: 'deposit_bytes', type: 'bytea' })
  depositBytes!: Buffer;

  /** The payer, or who swept. */
  @Column({ name: 'from_address', type: 'text', nullable: true })
  fromAddress!: string | null;

  @Column({ type: 'text' })
  asset!: string;

  /** What arrived, or what the merchant got. */
  @Column({ type: 'numeric', precision: 78, scale: 0 })
  amount!: string;

  @Column({ name: 'fee_amount', type: 'numeric', precision: 78, scale: 0, default: '0' })
  feeAmount!: string;

  @Column({ name: 'fee_to', type: 'text', nullable: true })
  feeTo!: string | null;

  @Column({ type: 'text' })
  method!: string;

  @Column({ type: 'text' })
  status!: string;

  /**
   * What the transfer means for its payment. `in`: `expected`, `wrong_asset`, `wrong_network` or
   * `unknown_asset`. `sweep`: `swept`, or `deferred` when the destination refused the money.
   */
  @Column({ type: 'text' })
  match!: string;

  @Column({ type: 'bytea', nullable: true })
  digest!: Buffer | null;

  /** Copied with `livemode` from the payment, so that one index lists the forwards of a merchant. */
  @Column({ name: 'merchant_id', type: 'uuid', nullable: true })
  merchantId!: string | null;

  @Column({ type: 'boolean', nullable: true })
  livemode!: boolean | null;

  /** When the monitor began to read the block that holds it. */
  @Column({ name: 'detected_at', type: 'timestamptz', default: () => 'now()' })
  detectedAt!: Date;

  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt!: Date | null;
}

/** What a deposit still holds of an asset, counting final transfers only. Nothing left, no row. */
@Entity({ name: 'unswept_balances' })
export class UnsweptBalanceEntity {
  @PrimaryColumn({ type: 'bytea' })
  digest!: Buffer;

  @PrimaryColumn({ type: 'text' })
  asset!: string;

  @Column({ type: 'numeric' })
  amount!: string;

  /** The destination refused the money, and no sweep has worked since. */
  @Column({ name: 'is_refused', type: 'boolean', default: false })
  isRefused!: boolean;

  /** When money last arrived, or a sweep last left some behind. */
  @Column({ name: 'waiting_since', type: 'timestamptz', default: () => 'now()' })
  waitingSince!: Date;

  /** How many tries failed since a sweep last moved money, in a simulation or once mined. */
  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  /** `null` once we stopped trying. */
  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true, default: () => 'now()' })
  nextAttemptAt!: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  /** Caps how many balances may share a batch with this one after a batch refusal or cancel. */
  @Column({ name: 'max_batch_size', type: 'integer', nullable: true })
  maxBatchSize!: number | null;

  /** Set while one of our transactions is sweeping it. */
  @Column({ name: 'operator_tx_id', type: 'uuid', nullable: true })
  operatorTxId!: string | null;

  /** Our transaction that was mined and should have moved it, until a sweep is recorded. */
  @Column({ name: 'mined_tx_id', type: 'uuid', nullable: true })
  minedTxId!: string | null;
}

/** Every transaction the operator signed, stored before it is sent so that a crash loses none. */
@Entity({ name: 'operator_txs' })
export class OperatorTxEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'text' })
  network!: string;

  @Column({ name: 'signer_address', type: 'text' })
  signerAddress!: string;

  @Column({ type: 'numeric', precision: 20, scale: 0, nullable: true })
  nonce!: string | null;

  @Column({ type: 'text' })
  purpose!: string;

  @Column({ name: 'raw_tx', type: 'bytea' })
  rawTx!: Buffer;

  @Column({ name: 'tx_hash', type: 'text' })
  txHash!: string;

  @Column({ name: 'fee_cap', type: 'numeric', precision: 78, scale: 0 })
  feeCap!: string;

  /** The last block height in which a Solana transaction can be mined. */
  @Column({ name: 'valid_until', type: 'numeric', precision: 20, scale: 0, nullable: true })
  validUntil!: string | null;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'bytea', array: true })
  digests!: Buffer[];

  @Column({ name: 'replaces_id', type: 'uuid', nullable: true })
  replacesId!: string | null;

  @Column({ name: 'broadcast_at', type: 'timestamptz', nullable: true })
  broadcastAt!: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'events' })
export class EventEntity {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  seq!: string;

  @Column({ type: 'text' })
  id!: string;

  @Column({ type: 'text' })
  type!: string;

  @Column({ type: 'bytea', nullable: true })
  digest!: Buffer | null;

  @Column({ name: 'merchant_id', type: 'uuid', nullable: true })
  merchantId!: string | null;

  /** What concerns the whole account counts as live. */
  @Column({ type: 'boolean' })
  livemode!: boolean;

  @Column({ type: 'jsonb' })
  data!: EventData;

  @Column({ name: 'dedupe_key', type: 'text' })
  dedupeKey!: string;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'fanned_out_at', type: 'timestamptz', nullable: true })
  fannedOutAt!: Date | null;
}

@Entity({ name: 'webhook_endpoints' })
export class WebhookEndpointEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid', nullable: true })
  merchantId!: string | null;

  @Column({ name: 'payment_digest', type: 'bytea', nullable: true })
  paymentDigest!: Buffer | null;

  @Column({ type: 'text' })
  url!: string;

  @Column({ name: 'envelope_version', type: 'smallint', default: 2 })
  envelopeVersion!: number;

  @Column({ type: 'text', default: 'active' })
  status!: string;

  @Column({ name: 'pending_url', type: 'text', nullable: true })
  pendingUrl!: string | null;

  @Column({ name: 'failing_since', type: 'timestamptz', nullable: true })
  failingSince!: Date | null;

  @Column({ type: 'text', array: true, nullable: true })
  types!: string[] | null;

  @Column({ name: 'disabled_at', type: 'timestamptz', nullable: true })
  disabledAt!: Date | null;

  @Column({ name: 'deleted_at', type: 'timestamptz', nullable: true })
  deletedAt!: Date | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

/** How one attempt to deliver an event ended. */
export interface DeliveryAttempt {
  readonly attempt: number;
  readonly at: string;
  readonly statusCode: number | null;
  readonly durationMs: number;
  readonly error: string | null;
  readonly signerAddress: string | null;
}

/** Those with a next attempt are what the relay still has to send. */
@Entity({ name: 'webhook_deliveries' })
export class WebhookDeliveryEntity {
  @PrimaryColumn({ name: 'event_seq', type: 'bigint' })
  eventSeq!: string;

  @PrimaryColumn({ name: 'endpoint_id', type: 'uuid' })
  endpointId!: string;

  /** Of the event, like its mode, so that the index of an endpoint's deliveries can have both. */
  @Column({ type: 'text' })
  type!: string;

  @Column({ type: 'boolean' })
  livemode!: boolean;

  /** Deliveries to one receiver are limited together. */
  @Column({ type: 'text' })
  receiver!: string;

  /** Set for a ping, whose answer decides about this URL. */
  @Column({ name: 'ping_url', type: 'text', nullable: true })
  pingUrl!: string | null;

  @Column({ type: 'text', default: 'pending' })
  status!: 'pending' | 'retrying' | 'delivered' | 'failed';

  /** Counts each one from its start, so it is also the number of the last. */
  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  /** The wait between two attempts grows with those that came after. */
  @Column({ name: 'attempts_before_resend', type: 'integer', default: 0 })
  attemptsBeforeResend!: number;

  /** The last `LOGGED_ATTEMPTS` that ended, oldest first. */
  @Column({ name: 'attempt_log', type: 'jsonb', default: () => `'[]'::jsonb` })
  attemptLog!: readonly DeliveryAttempt[];

  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true, default: () => 'now()' })
  nextAttemptAt!: Date | null;

  @Column({ name: 'gives_up_at', type: 'timestamptz' })
  givesUpAt!: Date;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

export const ALL_V2_ENTITIES = [
  MerchantEntity,
  MerchantWalletEntity,
  ApiKeyEntity,
  DestinationEntity,
  MerchantActionEntity,
  PaymentEntity,
  TransferEntity,
  OperatorTxEntity,
  UnsweptBalanceEntity,
  EventEntity,
  WebhookEndpointEntity,
  WebhookDeliveryEntity,
] as const;
