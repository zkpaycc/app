import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Expand-only extensions for WH-02 (relay fan-out/delivery columns & indexes),
 * AUTH-04 (`action_signatures`, `api_keys.name`, action FKs), and
 * AUTH-06 (`destination_changes` append-only ledger).
 */
export class RelayAndAuthExtensions1766200002000 implements MigrationInterface {
  name = 'RelayAndAuthExtensions1766200002000';

  async up(queryRunner: QueryRunner): Promise<void> {
    // WH-02: outbox claim index
    await queryRunner.query(`
      CREATE INDEX events_unclaimed ON events (seq) WHERE fanned_out_at IS NULL
    `);

    // WH-02: webhook_endpoints health & filtering columns
    await queryRunner.query(`
      ALTER TABLE webhook_endpoints
        ADD COLUMN status        text        NOT NULL DEFAULT 'active',
        ADD COLUMN pending_url   text,
        ADD COLUMN failing_since timestamptz,
        ADD COLUMN types         text[],
        ADD COLUMN deleted_at    timestamptz
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX webhook_endpoints_inline_unique
        ON webhook_endpoints (payment_digest)
        WHERE merchant_id IS NULL
    `);

    // WH-02: deliveries leasing, envelope version, window & claim indexes
    await queryRunner.query(`
      ALTER TABLE deliveries
        ADD COLUMN envelope_version  smallint    NOT NULL DEFAULT 2,
        ADD COLUMN lease_until       timestamptz,
        ADD COLUMN last_error        text,
        ADD COLUMN window_started_at timestamptz NOT NULL DEFAULT now()
    `);
    await queryRunner.query(`
      ALTER TABLE deliveries
        ADD CONSTRAINT deliveries_event_seq_endpoint_id_key UNIQUE (event_seq, endpoint_id)
    `);
    await queryRunner.query(`
      CREATE INDEX deliveries_due ON deliveries (next_attempt_at) WHERE status = 'pending'
    `);
    await queryRunner.query(`
      CREATE INDEX deliveries_leased ON deliveries (lease_until) WHERE status = 'in_flight'
    `);
    await queryRunner.query(`
      CREATE INDEX deliveries_per_endpoint ON deliveries (endpoint_id, status)
    `);

    // AUTH-04: append-only action_signatures + api_keys/merchant_wallets metadata
    await queryRunner.query(`
      CREATE TABLE action_signatures (
        id           uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id  uuid        NOT NULL,
        account      text        NOT NULL,
        action       text        NOT NULL,
        params       jsonb       NOT NULL,
        params_hash  bytea       NOT NULL,
        origin       text        NOT NULL,
        signed_text  text        NOT NULL,
        signature    text        NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT action_signatures_pkey PRIMARY KEY (id),
        CONSTRAINT action_signatures_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX action_signatures_by_merchant ON action_signatures (merchant_id, created_at DESC)`);

    await queryRunner.query(`
      ALTER TABLE api_keys
        ADD COLUMN name              text NOT NULL DEFAULT 'API Key',
        ADD COLUMN created_action_id uuid,
        ADD CONSTRAINT api_keys_name_check CHECK (char_length(name) BETWEEN 1 AND 64),
        ADD CONSTRAINT api_keys_created_action_id_fkey FOREIGN KEY (created_action_id) REFERENCES action_signatures (id)
    `);

    await queryRunner.query(`
      ALTER TABLE merchant_wallets
        ADD COLUMN added_action_id   uuid,
        ADD COLUMN joined_action_id  uuid,
        ADD COLUMN removed_action_id uuid,
        ADD CONSTRAINT merchant_wallets_added_action_id_fkey FOREIGN KEY (added_action_id) REFERENCES action_signatures (id),
        ADD CONSTRAINT merchant_wallets_joined_action_id_fkey FOREIGN KEY (joined_action_id) REFERENCES action_signatures (id),
        ADD CONSTRAINT merchant_wallets_removed_action_id_fkey FOREIGN KEY (removed_action_id) REFERENCES action_signatures (id)
    `);

    // AUTH-06: append-only destination_changes (immediate changes per D-171)
    await queryRunner.query(`
      CREATE TABLE destination_changes (
        id          uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id uuid        NOT NULL,
        action      text        NOT NULL,
        family      text        NOT NULL,
        old_caip10  text,
        new_caip10  text,
        signed_by   text        NOT NULL,
        action_id   uuid,
        applied_at  timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT destination_changes_pkey PRIMARY KEY (id),
        CONSTRAINT destination_changes_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id),
        CONSTRAINT destination_changes_action_id_fkey FOREIGN KEY (action_id) REFERENCES action_signatures (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX destination_changes_by_merchant ON destination_changes (merchant_id, applied_at DESC)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS destination_changes`);
    await queryRunner.query(`
      ALTER TABLE merchant_wallets
        DROP CONSTRAINT IF EXISTS merchant_wallets_added_action_id_fkey,
        DROP CONSTRAINT IF EXISTS merchant_wallets_joined_action_id_fkey,
        DROP CONSTRAINT IF EXISTS merchant_wallets_removed_action_id_fkey,
        DROP COLUMN IF EXISTS added_action_id,
        DROP COLUMN IF EXISTS joined_action_id,
        DROP COLUMN IF EXISTS removed_action_id
    `);
    await queryRunner.query(`
      ALTER TABLE api_keys
        DROP CONSTRAINT IF EXISTS api_keys_created_action_id_fkey,
        DROP CONSTRAINT IF EXISTS api_keys_name_check,
        DROP COLUMN IF EXISTS name,
        DROP COLUMN IF EXISTS created_action_id
    `);
    await queryRunner.query(`DROP TABLE IF EXISTS action_signatures`);
    await queryRunner.query(`DROP INDEX IF EXISTS deliveries_per_endpoint`);
    await queryRunner.query(`DROP INDEX IF EXISTS deliveries_leased`);
    await queryRunner.query(`DROP INDEX IF EXISTS deliveries_due`);
    await queryRunner.query(`
      ALTER TABLE deliveries
        DROP CONSTRAINT IF EXISTS deliveries_event_seq_endpoint_id_key,
        DROP COLUMN IF EXISTS envelope_version,
        DROP COLUMN IF EXISTS lease_until,
        DROP COLUMN IF EXISTS last_error,
        DROP COLUMN IF EXISTS window_started_at
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS webhook_endpoints_inline_unique`);
    await queryRunner.query(`
      ALTER TABLE webhook_endpoints
        DROP COLUMN IF EXISTS status,
        DROP COLUMN IF EXISTS pending_url,
        DROP COLUMN IF EXISTS failing_since,
        DROP COLUMN IF EXISTS types,
        DROP COLUMN IF EXISTS deleted_at
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS events_unclaimed`);
  }
}
