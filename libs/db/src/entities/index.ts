import { Column, Entity, PrimaryColumn, PrimaryGeneratedColumn } from 'typeorm';

@Entity({ name: 'process_heartbeats' })
export class ProcessHeartbeatEntity {
  @PrimaryColumn({ type: 'text' })
  role!: string;

  @PrimaryColumn({ name: 'instance_id', type: 'text' })
  instanceId!: string;

  @Column({ name: 'image_digest', type: 'text' })
  imageDigest!: string;

  @Column({ type: 'boolean' })
  ready!: boolean;

  @Column({ type: 'timestamptz' })
  at!: Date;
}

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

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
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

@Entity({ name: 'merchant_settings' })
export class MerchantSettingsEntity {
  @PrimaryColumn({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ name: 'tolerance_bps', type: 'integer', default: 0 })
  toleranceBps!: number;

  @Column({ name: 'fiat_currency', type: 'char', length: 3, default: 'USD' })
  fiatCurrency!: string;

  @Column({ name: 'price_hold_seconds', type: 'integer', default: 900 })
  priceHoldSeconds!: number;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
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

@Entity({ name: 'action_signatures' })
export class ActionSignatureEntity {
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

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

@Entity({ name: 'destination_changes' })
export class DestinationChangeEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'merchant_id', type: 'uuid' })
  merchantId!: string;

  @Column({ type: 'text' })
  action!: string;

  @Column({ type: 'text' })
  family!: string;

  @Column({ name: 'old_caip10', type: 'text', nullable: true })
  oldCaip10!: string | null;

  @Column({ name: 'new_caip10', type: 'text', nullable: true })
  newCaip10!: string | null;

  @Column({ name: 'signed_by', type: 'text' })
  signedBy!: string;

  @Column({ name: 'action_id', type: 'uuid', nullable: true })
  actionId!: string | null;

  @Column({ name: 'applied_at', type: 'timestamptz', default: () => 'now()' })
  appliedAt!: Date;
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

  @Column({ name: 'received_confirmed', type: 'numeric', precision: 78, scale: 0, default: '0' })
  receivedConfirmed!: string;

  @Column({ name: 'received_pending', type: 'numeric', precision: 78, scale: 0, default: '0' })
  receivedPending!: string;

  @Column({ name: 'first_seen_at', type: 'timestamptz', nullable: true })
  firstSeenAt!: Date | null;

  @Column({ name: 'paid_at', type: 'timestamptz', nullable: true })
  paidAt!: Date | null;

  @Column({ name: 'status_changed_at', type: 'timestamptz', nullable: true })
  statusChangedAt!: Date | null;

  @Column({ name: 'last_checkout_activity_at', type: 'timestamptz', nullable: true })
  lastCheckoutActivityAt!: Date | null;

  @Column({ name: 'destination_retired_at', type: 'timestamptz', nullable: true })
  destinationRetiredAt!: Date | null;

  @Column({ name: 'state_version', type: 'integer', default: 0 })
  stateVersion!: number;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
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

@Entity({ name: 'order_payments' })
export class OrderPaymentEntity {
  @PrimaryColumn({ type: 'text' })
  handle!: string;

  @PrimaryColumn({ type: 'bytea' })
  digest!: Buffer;

  @Column({ type: 'smallint' })
  position!: number;
}

@Entity({ name: 'watched_deposits' })
export class WatchedDepositEntity {
  @PrimaryColumn({ type: 'bytea' })
  digest!: Buffer;

  @Column({ type: 'text' })
  family!: string;

  @Column({ type: 'text' })
  network!: string;

  @PrimaryColumn({ type: 'text' })
  address!: string;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ type: 'text', nullable: true })
  asset!: string | null;

  @Column({ type: 'text', default: 'hot' })
  tier!: string;

  @Column({ name: 'registered_at', type: 'timestamptz', default: () => 'now()' })
  registeredAt!: Date;
}

@Entity({ name: 'transfers' })
export class TransferEntity {
  @PrimaryGeneratedColumn('identity', { type: 'bigint' })
  id!: string;

  @Column({ type: 'text' })
  network!: string;

  @Column({ name: 'tx_hash', type: 'text' })
  txHash!: string;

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

@Entity({ name: 'settlements' })
export class SettlementEntity {
  @PrimaryGeneratedColumn('identity', { type: 'bigint' })
  id!: string;

  @Column({ type: 'text' })
  network!: string;

  @Column({ name: 'tx_hash', type: 'text' })
  txHash!: string;

  @Column({ type: 'text' })
  source!: string;

  @Column({ type: 'bytea' })
  digest!: Buffer;

  @Column({ name: 'deposit_bytes', type: 'bytea' })
  depositBytes!: Buffer;

  @Column({ type: 'text' })
  asset!: string;

  @Column({ type: 'text' })
  kind!: string;

  @Column({ name: 'merchant_amount', type: 'numeric', precision: 78, scale: 0 })
  merchantAmount!: string;

  @Column({ name: 'fee_amount', type: 'numeric', precision: 78, scale: 0, default: '0' })
  feeAmount!: string;

  @Column({ name: 'fee_to', type: 'text', nullable: true })
  feeTo!: string | null;

  @Column({ name: 'swept_by', type: 'text', nullable: true })
  sweptBy!: string | null;

  @Column({ name: 'block_number', type: 'numeric', precision: 20, scale: 0 })
  blockNumber!: string;

  @Column({ name: 'block_time', type: 'timestamptz' })
  blockTime!: Date;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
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

@Entity({ name: 'monitor_blocks' })
export class MonitorBlockEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @PrimaryColumn({ name: 'block_number', type: 'numeric', precision: 20, scale: 0 })
  blockNumber!: string;

  @PrimaryColumn({ name: 'block_hash', type: 'text' })
  blockHash!: string;

  @Column({ name: 'parent_hash', type: 'text' })
  parentHash!: string;

  @Column({ name: 'block_time', type: 'timestamptz' })
  blockTime!: Date;

  @Column({ type: 'text', default: 'ingested' })
  status!: string;
}

@Entity({ name: 'monitor_address_cursors' })
export class MonitorAddressCursorEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @PrimaryColumn({ type: 'text' })
  address!: string;

  @Column({ name: 'last_signature', type: 'text', nullable: true })
  lastSignature!: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'monitor_leases' })
export class MonitorLeaseEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @Column({ type: 'text' })
  holder!: string;

  @Column({ type: 'bigint', default: '1' })
  fence!: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;
}

@Entity({ name: 'sweeper_leases' })
export class SweeperLeaseEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @Column({ type: 'text' })
  holder!: string;

  @Column({ type: 'bigint', default: '1' })
  fence!: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt!: Date;
}

@Entity({ name: 'sweep_transactions' })
export class SweepTransactionEntity {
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

@Entity({ name: 'sweep_jobs' })
export class SweepJobEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'text' })
  network!: string;

  @Column({ name: 'deposit_bytes', type: 'bytea' })
  depositBytes!: Buffer;

  @Column({ type: 'bytea', array: true })
  digests!: Buffer[];

  @Column({ type: 'text', array: true })
  assets!: string[];

  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'text', default: 'building' })
  state!: string;

  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  @Column({ name: 'next_attempt_at', type: 'timestamptz', nullable: true })
  nextAttemptAt!: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil!: Date | null;

  @Column({ name: 'sweep_transaction_id', type: 'uuid', nullable: true })
  sweepTransactionId!: string | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'asset_policies' })
export class AssetPolicyEntity {
  @PrimaryColumn({ type: 'text' })
  network!: string;

  @PrimaryColumn({ type: 'text' })
  asset!: string;

  @Column({ name: 'min_amount', type: 'numeric', precision: 78, scale: 0 })
  minAmount!: string;

  @Column({ name: 'sweep_threshold', type: 'numeric', precision: 78, scale: 0 })
  sweepThreshold!: string;

  @Column({ type: 'jsonb', default: () => `'{}'::jsonb` })
  inputs!: Record<string, unknown>;

  @Column({ name: 'computed_at', type: 'timestamptz', default: () => 'now()' })
  computedAt!: Date;
}

@Entity({ name: 'prefund_requests' })
export class PrefundRequestEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ type: 'bytea' })
  digest!: Buffer;

  @Column({ type: 'text' })
  network!: string;

  @Column({ type: 'text' })
  reason!: string;

  @Column({ type: 'text', default: 'queued' })
  status!: string;

  @Column({ type: 'numeric', precision: 78, scale: 0, nullable: true })
  cost!: string | null;

  @Column({ name: 'tx_hash', type: 'text', nullable: true })
  txHash!: string | null;

  @Column({ name: 'requested_ip_hash', type: 'bytea', nullable: true })
  requestedIpHash!: Buffer | null;

  @Column({ name: 'sweep_transaction_id', type: 'uuid', nullable: true })
  sweepTransactionId!: string | null;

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

@Entity({ name: 'deliveries' })
export class DeliveryEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'event_seq', type: 'bigint' })
  eventSeq!: string;

  @Column({ name: 'endpoint_id', type: 'uuid' })
  endpointId!: string;

  @Column({ type: 'text', default: 'pending' })
  status!: string;

  @Column({ type: 'integer', default: 0 })
  attempts!: number;

  @Column({ name: 'next_attempt_at', type: 'timestamptz', default: () => 'now()' })
  nextAttemptAt!: Date;

  @Column({ name: 'last_status_code', type: 'smallint', nullable: true })
  lastStatusCode!: number | null;

  @Column({ name: 'envelope_version', type: 'smallint', default: 2 })
  envelopeVersion!: number;

  @Column({ name: 'lease_until', type: 'timestamptz', nullable: true })
  leaseUntil!: Date | null;

  @Column({ name: 'last_error', type: 'text', nullable: true })
  lastError!: string | null;

  @Column({ name: 'window_started_at', type: 'timestamptz', default: () => 'now()' })
  windowStartedAt!: Date;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt!: Date;
}

@Entity({ name: 'delivery_attempts' })
export class DeliveryAttemptEntity {
  @PrimaryGeneratedColumn('uuid')
  id!: string;

  @Column({ name: 'delivery_id', type: 'uuid' })
  deliveryId!: string;

  @Column({ type: 'integer' })
  attempt!: number;

  @Column({ type: 'timestamptz', default: () => 'now()' })
  at!: Date;

  @Column({ name: 'status_code', type: 'smallint', nullable: true })
  statusCode!: number | null;

  @Column({ name: 'duration_ms', type: 'integer' })
  durationMs!: number;

  @Column({ type: 'text', nullable: true })
  error!: string | null;

  @Column({ name: 'signer_address', type: 'text', nullable: true })
  signerAddress!: string | null;
}

@Entity({ name: 'idempotency_keys' })
export class IdempotencyKeyEntity {
  @PrimaryColumn({ type: 'text' })
  scope!: string;

  @PrimaryColumn({ type: 'text' })
  key!: string;

  @Column({ name: 'request_hash', type: 'bytea' })
  requestHash!: Buffer;

  @Column({ name: 'status_code', type: 'smallint', nullable: true })
  statusCode!: number | null;

  @Column({ name: 'locked_until', type: 'timestamptz', nullable: true })
  lockedUntil!: Date | null;

  @Column({ type: 'jsonb', nullable: true })
  response!: Record<string, unknown> | null;

  @Column({ name: 'created_at', type: 'timestamptz', default: () => 'now()' })
  createdAt!: Date;
}

export const ALL_V2_ENTITIES = [
  ProcessHeartbeatEntity,
  MerchantEntity,
  MerchantWalletEntity,
  ApiKeyEntity,
  MerchantSettingsEntity,
  DestinationEntity,
  ActionSignatureEntity,
  DestinationChangeEntity,
  PaymentEntity,
  OrderEntity,
  OrderPaymentEntity,
  WatchedDepositEntity,
  TransferEntity,
  SettlementEntity,
  MonitorCursorEntity,
  MonitorBlockEntity,
  MonitorAddressCursorEntity,
  MonitorLeaseEntity,
  SweeperLeaseEntity,
  SweepTransactionEntity,
  SweepJobEntity,
  AssetPolicyEntity,
  PrefundRequestEntity,
  EventEntity,
  WebhookEndpointEntity,
  DeliveryEntity,
  DeliveryAttemptEntity,
  IdempotencyKeyEntity,
] as const;
