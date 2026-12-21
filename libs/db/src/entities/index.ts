import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'merchants' })
export class MerchantEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'display_name', type: 'text', nullable: true })
  displayName!: string | null;

  @Column({ name: 'alert_email', type: 'text', nullable: true })
  alertEmail!: string | null;

  @Column({ type: 'text', default: 'active' })
  status!: string;

  @Column({ name: 'tolerance_bps', type: 'integer', default: 0 })
  toleranceBps!: number;

  @Column({ name: 'fiat_currency', type: 'char', length: 3, default: 'USD' })
  fiatCurrency!: string;

  @Column({ name: 'price_hold_seconds', type: 'integer', default: 900 })
  priceHoldSeconds!: number;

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

  @Column({ type: 'text' })
  status!: string;

  @Column({ name: 'owner_signature', type: 'text' })
  ownerSignature!: string;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

/**
 * Unified signed audit log for sensitive owner actions (destination changes/retires, API key
 * creation, wallet linking/removal, alert email updates). Replaces `action_signatures` +
 * `destination_changes`.
 */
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

  @Column({ type: 'text', nullable: true })
  family!: string | null;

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

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

@Entity({ name: 'orders' })
export class OrderEntity {
  @PrimaryColumn({ type: 'text' })
  handle!: string;

  @Column({ name: 'merchant_id', type: 'uuid', nullable: true })
  merchantId!: string | null;

  @Column({ type: 'text', nullable: true })
  label!: string | null;

  @Column({ name: 'line_items', type: 'jsonb', default: () => `'[]'::jsonb` })
  lineItems!: unknown[];

  @Column({ name: 'fiat_currency', type: 'char', length: 3, nullable: true })
  fiatCurrency!: string | null;

  @Column({ name: 'fiat_total', type: 'numeric', precision: 24, scale: 4, nullable: true })
  fiatTotal!: string | null;

  @Column({ type: 'jsonb', nullable: true })
  customer!: Record<string, unknown> | null;

  @Column({ name: 'due_date', type: 'date', nullable: true })
  dueDate!: string | null;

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
   * Canonical normalized watch key for `Index Only Scan` Bloom-filter loading (eliminates separate
   * `watched_deposits` table; lowercase for case-insensitive families, exact for case-sensitive ones).
   */
  @Column({ name: 'watch_address', type: 'text' })
  watchAddress!: string;

  @Column({ name: 'order_handle', type: 'text', nullable: true })
  orderHandle!: string | null;

  @Column({ name: 'order_position', type: 'smallint', nullable: true })
  orderPosition!: number | null;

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

  @Column({ name: 'refund_tx_hash', type: 'text', nullable: true })
  refundTxHash!: string | null;

  @Column({ type: 'jsonb', default: () => `'{}'::jsonb` })
  metadata!: Record<string, string>;

  @Column({ name: 'merchant_reference', type: 'text', nullable: true })
  merchantReference!: string | null;

  @Column({ name: 'redirect_url', type: 'text', nullable: true })
  redirectUrl!: string | null;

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

  @Column({ name: 'received_pending', type: 'numeric', default: '0' })
  receivedPending!: string;

  @Column({ name: 'first_seen_at', type: 'timestamptz', nullable: true })
  firstSeenAt!: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt!: Date | null;

  @Column({ name: 'status_changed_at', type: 'timestamptz', nullable: true })
  statusChangedAt!: Date | null;

  @Column({ name: 'destination_retired_at', type: 'timestamptz', nullable: true })
  destinationRetiredAt!: Date | null;

  @Column({ name: 'state_version', type: 'integer', default: 0 })
  stateVersion!: number;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

/**
 * Unified on-chain transfer & sweep settlement ledger:
 * - `direction = 'in'`: incoming deposit (`amount` = received, `fee_amount = 0`, `match` in
 *   `'expected' | 'wrong_asset' | 'wrong_network' | 'unknown_asset'`).
 * - `direction = 'sweep'`: outgoing sweep settlement (`amount` = merchant net, `fee_amount` = protocol
 *   fee, `from_address` = swept_by caller, `match` in `'swept' | 'deferred'`). Unfinalized sweeps
 *   are inserted with `status = 'detected'` and promote atomically to `'confirmed'` at finality.
 */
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

  @Column({ name: 'from_address', type: 'text', nullable: true })
  fromAddress!: string | null;

  @Column({ type: 'text' })
  asset!: string;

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

  @Column({ type: 'integer', nullable: true })
  confirmations!: number | null;

  @Column({ name: 'confirmations_required', type: 'integer', nullable: true })
  confirmationsRequired!: number | null;

  @Column({ type: 'text', default: 'payment' })
  role!: string;

  @Column({ type: 'text', nullable: true })
  match!: string | null;

  @Column({ type: 'bytea', nullable: true })
  digest!: Buffer | null;

  @Column({ name: 'detected_at', type: 'timestamptz', default: () => 'now()' })
  detectedAt!: Date;

  @Column({ name: 'confirmed_at', type: 'timestamptz', nullable: true })
  confirmedAt!: Date | null;
}

@Entity({ name: 'monitor_cursors' })
export class MonitorCursorEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @Column({ name: 'tip_block', type: 'numeric', precision: 20, scale: 0 })
  tipBlock!: string;

  @Column({ name: 'tip_hash', type: 'text' })
  tipHash!: string;

  @Column({ name: 'final_block', type: 'numeric', precision: 20, scale: 0 })
  finalBlock!: string;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

/**
 * Pre-broadcast signed operator transaction ledger (sweeps, prefunds, evacuations).
 * Persisted before broadcast so crashes never lose or reuse EVM nonces or RBF fee-bump history.
 */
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

  @Column({ type: 'bytea' })
  unsigned!: Buffer;

  @Column({ name: 'raw_tx', type: 'bytea' })
  rawTx!: Buffer;

  @Column({ name: 'tx_hash', type: 'text' })
  txHash!: string;

  @Column({ name: 'fee_cap', type: 'numeric', precision: 78, scale: 0, nullable: true })
  feeCap!: string | null;

  @Column({ name: 'fee_params', type: 'jsonb', default: () => `'{}'::jsonb` })
  feeParams!: Record<string, unknown>;

  @Column({ type: 'text' })
  status!: string;

  @Column({ type: 'bytea', array: true })
  digests!: Buffer[];

  @Column({ name: 'replaces_id', type: 'uuid', nullable: true })
  replacesId!: string | null;

  @Column({ name: 'broadcast_at', type: 'timestamptz', nullable: true })
  broadcastAt!: Date | null;

  @Column({ name: 'included_block', type: 'numeric', precision: 20, scale: 0, nullable: true })
  includedBlock!: string | null;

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

  @Column({ type: 'jsonb' })
  data!: Record<string, unknown>;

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

/**
 * Append-only webhook delivery attempt audit log (BullMQ 6 owns scheduling, retries, 3-day backoff,
 * and leases; this table records every attempt outcome for dashboard visibility and replay checks).
 */
@Entity({ name: 'webhook_deliveries' })
export class WebhookDeliveryEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'event_seq', type: 'bigint' })
  eventSeq!: string;

  @Column({ name: 'endpoint_id', type: 'uuid' })
  endpointId!: string;

  @Column({ type: 'integer' })
  attempt!: number;

  @Column({ type: 'text' })
  status!: string;

  @Column({ name: 'status_code', type: 'smallint', nullable: true })
  statusCode!: number | null;

  @Column({ name: 'duration_ms', type: 'integer' })
  durationMs!: number;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ name: 'signer_address', type: 'text', nullable: true })
  signerAddress!: string | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

export const ALL_V2_ENTITIES = [
  MerchantEntity,
  MerchantWalletEntity,
  ApiKeyEntity,
  DestinationEntity,
  MerchantActionEntity,
  OrderEntity,
  PaymentEntity,
  TransferEntity,
  MonitorCursorEntity,
  OperatorTxEntity,
  EventEntity,
  WebhookEndpointEntity,
  WebhookDeliveryEntity,
] as const;
