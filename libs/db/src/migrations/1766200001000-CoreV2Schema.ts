import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CoreV2Schema1766200001000 implements MigrationInterface {
  name = 'CoreV2Schema1766200001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    // ------------------------------------------------------------------
    // Merchants, operational wallets, API keys, settings, destinations
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE merchants (
        id            uuid        NOT NULL DEFAULT gen_random_uuid(),
        display_name  text,
        alert_email   text,
        status        text        NOT NULL DEFAULT 'active',
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT merchants_pkey PRIMARY KEY (id),
        CONSTRAINT merchants_display_name_check CHECK (char_length(display_name) <= 120),
        CONSTRAINT merchants_alert_email_check CHECK (char_length(alert_email) <= 254)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE merchant_wallets (
        id              uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id     uuid        NOT NULL,
        family          text        NOT NULL,
        address         text        NOT NULL,
        verified_chain  text,
        role            text        NOT NULL,
        link_signature  text,
        added_at        timestamptz NOT NULL DEFAULT now(),
        removed_at      timestamptz,
        CONSTRAINT merchant_wallets_pkey PRIMARY KEY (id),
        CONSTRAINT merchant_wallets_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX merchant_wallets_active
        ON merchant_wallets (family, address)
        WHERE removed_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX merchant_wallets_one_owner
        ON merchant_wallets (merchant_id)
        WHERE role = 'owner' AND removed_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE api_keys (
        id            uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id   uuid        NOT NULL,
        prefix        text        NOT NULL,
        secret_hash   bytea       NOT NULL,
        scopes        text[]      NOT NULL,
        test_mode     boolean     NOT NULL,
        last_used_at  timestamptz,
        revoked_at    timestamptz,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT api_keys_pkey PRIMARY KEY (id),
        CONSTRAINT api_keys_prefix_key UNIQUE (prefix),
        CONSTRAINT api_keys_prefix_check CHECK (prefix ~ '^[0-9A-Za-z]{8}$'),
        CONSTRAINT api_keys_secret_hash_check CHECK (octet_length(secret_hash) = 32),
        CONSTRAINT api_keys_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX api_keys_by_merchant ON api_keys (merchant_id)`);

    await queryRunner.query(`
      CREATE TABLE merchant_settings (
        merchant_id         uuid        NOT NULL,
        tolerance_bps       integer     NOT NULL DEFAULT 0,
        fiat_currency       char(3)     NOT NULL DEFAULT 'USD',
        price_hold_seconds  integer     NOT NULL DEFAULT 900,
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT merchant_settings_pkey PRIMARY KEY (merchant_id),
        CONSTRAINT merchant_settings_tolerance_bps_check CHECK (tolerance_bps BETWEEN 0 AND 1000),
        CONSTRAINT merchant_settings_fiat_currency_check CHECK (fiat_currency ~ '^[A-Z]{3}$'),
        CONSTRAINT merchant_settings_price_hold_seconds_check CHECK (price_hold_seconds BETWEEN 60 AND 86400),
        CONSTRAINT merchant_settings_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE destinations (
        id               uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id      uuid        NOT NULL,
        family           text        NOT NULL,
        destination      bytea       NOT NULL,
        caip10           text        NOT NULL,
        status           text        NOT NULL,
        owner_signature  text        NOT NULL,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT destinations_pkey PRIMARY KEY (id),
        CONSTRAINT destinations_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX destinations_lookup
        ON destinations (merchant_id, family, destination)
        WHERE status = 'active'
    `);

    // ------------------------------------------------------------------
    // Payments (keyed by 32-byte digest, v2 only per D-168)
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE payments (
        digest                    bytea          NOT NULL,
        id_bytes                  bytea          NOT NULL,
        format                    smallint       NOT NULL DEFAULT 2,
        family                    text           NOT NULL,
        scheme                    smallint       NOT NULL,
        network_ref               bytea          NOT NULL,
        network                   text           NOT NULL,
        anchor                    bytea          NOT NULL,
        destination               bytea          NOT NULL,
        destination_caip10        text           NOT NULL,
        nonce                     bytea          NOT NULL,
        terms                     bytea          NOT NULL,
        asset                     text           NOT NULL,
        amount                    numeric(78,0),
        quote_expiry              timestamptz,
        deposit_bytes             bytea          NOT NULL,
        deposit_address           text           NOT NULL,
        ref                       char(10)       NOT NULL,
        kind                      text           NOT NULL,
        livemode                  boolean        NOT NULL,
        merchant_id               uuid,
        registered_via            text           NOT NULL,
        registrant_ip_hash        bytea,
        tolerance_bps             integer        NOT NULL DEFAULT 0,
        sweep_threshold           numeric(78,0)  NOT NULL DEFAULT 0,
        resolution                text,
        refund_tx_hash            text,
        metadata                  jsonb          NOT NULL DEFAULT '{}'::jsonb,
        merchant_reference        text,
        redirect_url              text,
        status                    text           NOT NULL DEFAULT 'waiting',
        amount_status             text           NOT NULL DEFAULT 'waiting',
        settlement_status         text           NOT NULL DEFAULT 'none',
        exceptions                text[]         NOT NULL DEFAULT '{}'::text[],
        received_confirmed        numeric(78,0)  NOT NULL DEFAULT 0,
        received_pending          numeric(78,0)  NOT NULL DEFAULT 0,
        first_seen_at             timestamptz,
        paid_at                   timestamptz,
        status_changed_at         timestamptz,
        last_checkout_activity_at timestamptz,
        destination_retired_at    timestamptz,
        state_version             integer        NOT NULL DEFAULT 0,
        created_at                timestamptz    NOT NULL DEFAULT now(),
        updated_at                timestamptz    NOT NULL DEFAULT now(),
        CONSTRAINT payments_pkey PRIMARY KEY (digest),
        CONSTRAINT payments_digest_check CHECK (octet_length(digest) = 32),
        CONSTRAINT payments_id_bytes_check CHECK (octet_length(id_bytes) BETWEEN 1 AND 512),
        CONSTRAINT payments_format_check CHECK (format = 2),
        CONSTRAINT payments_nonce_check CHECK (octet_length(nonce) = 16),
        CONSTRAINT payments_ref_check CHECK (ref ~ '^[0-9A-HJKMNP-TV-Z]{10}$'),
        CONSTRAINT payments_tolerance_bps_check CHECK (tolerance_bps BETWEEN 0 AND 1000),
        CONSTRAINT payments_state_version_check CHECK (state_version >= 0),
        CONSTRAINT payments_family_deposit_bytes_key UNIQUE (family, deposit_bytes),
        CONSTRAINT payments_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX payments_owner_list ON payments (merchant_id, created_at DESC, digest)`);
    await queryRunner.query(`CREATE INDEX payments_by_ref ON payments (ref)`);
    await queryRunner.query(`CREATE INDEX payments_by_merchant_ref ON payments (merchant_id, merchant_reference)`);
    await queryRunner.query(`CREATE INDEX payments_for_sweeper ON payments (network, asset, status)`);

    // ------------------------------------------------------------------
    // Orders & order_payments
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE orders (
        handle         text           NOT NULL,
        merchant_id    uuid,
        label          text,
        line_items     jsonb          NOT NULL DEFAULT '[]'::jsonb,
        fiat_currency  char(3),
        fiat_total     numeric(24,4),
        customer       jsonb,
        due_date       date,
        created_at     timestamptz    NOT NULL DEFAULT now(),
        CONSTRAINT orders_pkey PRIMARY KEY (handle),
        CONSTRAINT orders_handle_check CHECK (handle ~ '^[0-9A-HJKMNP-TV-Z]{12}$'),
        CONSTRAINT orders_label_check CHECK (char_length(label) <= 200),
        CONSTRAINT orders_fiat_pair_check CHECK ((fiat_currency IS NULL) = (fiat_total IS NULL)),
        CONSTRAINT orders_anon_customer_check CHECK (merchant_id IS NOT NULL OR customer IS NULL),
        CONSTRAINT orders_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX orders_owner ON orders (merchant_id, created_at DESC, handle)
      WHERE merchant_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE order_payments (
        handle    text     NOT NULL,
        digest    bytea    NOT NULL,
        position  smallint NOT NULL,
        CONSTRAINT order_payments_pkey PRIMARY KEY (handle, digest),
        CONSTRAINT order_payments_digest_key UNIQUE (digest),
        CONSTRAINT order_payments_handle_position_key UNIQUE (handle, position),
        CONSTRAINT order_payments_position_check CHECK (position BETWEEN 0 AND 9),
        CONSTRAINT order_payments_handle_fkey FOREIGN KEY (handle) REFERENCES orders (handle),
        CONSTRAINT order_payments_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest)
      )
    `);

    // ------------------------------------------------------------------
    // Monitor & chain-fact tables (transfers, watched_deposits, cursors)
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE watched_deposits (
        digest        bytea       NOT NULL,
        family        text        NOT NULL,
        network       text        NOT NULL,
        address       text        NOT NULL,
        kind          text        NOT NULL,
        asset         text,
        tier          text        NOT NULL DEFAULT 'hot',
        registered_at timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT watched_deposits_pkey PRIMARY KEY (digest, address),
        CONSTRAINT watched_deposits_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest)
      )
    `);
    await queryRunner.query(`CREATE INDEX watched_deposits_lookup ON watched_deposits (family, address)`);

    await queryRunner.query(`
      CREATE TABLE transfers (
        id                     bigint GENERATED ALWAYS AS IDENTITY,
        network                text          NOT NULL,
        tx_hash                text          NOT NULL,
        source                 text          NOT NULL,
        block_number           numeric(20,0) NOT NULL,
        block_hash             text          NOT NULL,
        block_time             timestamptz   NOT NULL,
        deposit_bytes          bytea         NOT NULL,
        from_address           text,
        asset                  text          NOT NULL,
        amount                 numeric(78,0) NOT NULL,
        method                 text          NOT NULL,
        status                 text          NOT NULL,
        confirmations          integer,
        confirmations_required integer,
        role                   text          NOT NULL DEFAULT 'payment',
        match                  text,
        digest                 bytea,
        detected_at            timestamptz   NOT NULL DEFAULT now(),
        confirmed_at           timestamptz,
        CONSTRAINT transfers_pkey PRIMARY KEY (id),
        CONSTRAINT transfers_network_tx_hash_source_key UNIQUE (network, tx_hash, source),
        CONSTRAINT transfers_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest)
      )
    `);
    await queryRunner.query(`CREATE INDEX transfers_by_payment ON transfers (digest, block_number) WHERE digest IS NOT NULL`);
    await queryRunner.query(`CREATE INDEX transfers_by_deposit ON transfers (deposit_bytes)`);
    await queryRunner.query(`
      CREATE INDEX transfers_unconfirmed ON transfers (network, block_number)
      WHERE status IN ('detected', 'confirming')
    `);

    await queryRunner.query(`
      CREATE TABLE monitor_cursors (
        network       text          NOT NULL,
        tip_block     numeric(20,0) NOT NULL,
        tip_hash      text          NOT NULL,
        final_block   numeric(20,0) NOT NULL,
        updated_at    timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT monitor_cursors_pkey PRIMARY KEY (network)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE monitor_blocks (
        network       text          NOT NULL,
        block_number  numeric(20,0) NOT NULL,
        block_hash    text          NOT NULL,
        parent_hash   text          NOT NULL,
        block_time    timestamptz   NOT NULL,
        status        text          NOT NULL DEFAULT 'ingested',
        CONSTRAINT monitor_blocks_pkey PRIMARY KEY (network, block_number, block_hash)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX monitor_blocks_ingested
        ON monitor_blocks (network, block_number)
        WHERE status = 'ingested'
    `);

    await queryRunner.query(`
      CREATE TABLE monitor_address_cursors (
        network        text        NOT NULL,
        address        text        NOT NULL,
        last_signature text,
        updated_at     timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT monitor_address_cursors_pkey PRIMARY KEY (network, address)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE monitor_leases (
        network    text        NOT NULL,
        holder     text        NOT NULL,
        fence      bigint      NOT NULL DEFAULT 1,
        expires_at timestamptz NOT NULL,
        CONSTRAINT monitor_leases_pkey PRIMARY KEY (network)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE sweeper_leases (
        network    text        NOT NULL,
        holder     text        NOT NULL,
        fence      bigint      NOT NULL DEFAULT 1,
        expires_at timestamptz NOT NULL,
        CONSTRAINT sweeper_leases_pkey PRIMARY KEY (network)
      )
    `);

    // ------------------------------------------------------------------
    // Settlements & sweeper tables
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE settlements (
        id               bigint GENERATED ALWAYS AS IDENTITY,
        network          text          NOT NULL,
        tx_hash          text          NOT NULL,
        source           text          NOT NULL,
        digest           bytea         NOT NULL,
        deposit_bytes    bytea         NOT NULL,
        asset            text          NOT NULL,
        kind             text          NOT NULL,
        merchant_amount  numeric(78,0) NOT NULL,
        fee_amount       numeric(78,0) NOT NULL DEFAULT 0,
        fee_to           text,
        swept_by         text,
        block_number     numeric(20,0) NOT NULL,
        block_time       timestamptz   NOT NULL,
        created_at       timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT settlements_pkey PRIMARY KEY (id),
        CONSTRAINT settlements_network_tx_hash_source_key UNIQUE (network, tx_hash, source),
        CONSTRAINT settlements_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest)
      )
    `);
    await queryRunner.query(`CREATE INDEX settlements_by_payment ON settlements (digest, block_number)`);

    await queryRunner.query(`
      CREATE TABLE sweep_transactions (
        id               uuid          NOT NULL DEFAULT gen_random_uuid(),
        network          text          NOT NULL,
        signer_address   text          NOT NULL,
        nonce            numeric(20,0),
        purpose          text          NOT NULL,
        unsigned         bytea         NOT NULL,
        raw_tx           bytea         NOT NULL,
        tx_hash          text          NOT NULL,
        fee_cap          numeric(78,0),
        fee_params       jsonb         NOT NULL DEFAULT '{}'::jsonb,
        status           text          NOT NULL,
        digests          bytea[]       NOT NULL,
        replaces_id      uuid,
        broadcast_at     timestamptz,
        included_block   numeric(20,0),
        created_at       timestamptz   NOT NULL DEFAULT now(),
        updated_at       timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT sweep_transactions_pkey PRIMARY KEY (id),
        CONSTRAINT sweep_transactions_network_tx_hash_key UNIQUE (network, tx_hash),
        CONSTRAINT sweep_transactions_replaces_id_fkey FOREIGN KEY (replaces_id) REFERENCES sweep_transactions (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX sweep_transactions_by_nonce ON sweep_transactions (network, signer_address, nonce)`);
    await queryRunner.query(`
      CREATE INDEX sweep_transactions_open ON sweep_transactions (network, status)
      WHERE status IN ('signed', 'broadcast')
    `);

    await queryRunner.query(`
      CREATE TABLE sweep_jobs (
        id                    uuid        NOT NULL DEFAULT gen_random_uuid(),
        network               text        NOT NULL,
        deposit_bytes         bytea       NOT NULL,
        digests               bytea[]     NOT NULL,
        assets                text[]      NOT NULL,
        reason                text        NOT NULL,
        state                 text        NOT NULL DEFAULT 'building',
        attempts              integer     NOT NULL DEFAULT 0,
        next_attempt_at       timestamptz,
        last_error            text,
        lease_until           timestamptz,
        sweep_transaction_id  uuid,
        created_at            timestamptz NOT NULL DEFAULT now(),
        updated_at            timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT sweep_jobs_pkey PRIMARY KEY (id),
        CONSTRAINT sweep_jobs_sweep_transaction_id_fkey FOREIGN KEY (sweep_transaction_id) REFERENCES sweep_transactions (id)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX sweep_jobs_claim ON sweep_jobs (network, state, next_attempt_at)
      WHERE state IN ('building', 'signing', 'broadcast', 'included')
    `);
    await queryRunner.query(`
      CREATE INDEX sweep_jobs_lease ON sweep_jobs (lease_until)
      WHERE lease_until IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX sweep_jobs_one_in_flight ON sweep_jobs (network, deposit_bytes)
      WHERE state IN ('building', 'signing', 'broadcast', 'included')
    `);

    await queryRunner.query(`
      CREATE TABLE asset_policies (
        network          text          NOT NULL,
        asset            text          NOT NULL,
        min_amount       numeric(78,0) NOT NULL,
        sweep_threshold  numeric(78,0) NOT NULL,
        inputs           jsonb         NOT NULL DEFAULT '{}'::jsonb,
        computed_at      timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT asset_policies_pkey PRIMARY KEY (network, asset)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE prefund_requests (
        id                    uuid          NOT NULL DEFAULT gen_random_uuid(),
        digest                bytea         NOT NULL,
        network               text          NOT NULL,
        reason                text          NOT NULL,
        status                text          NOT NULL DEFAULT 'queued',
        cost                  numeric(78,0),
        tx_hash               text,
        requested_ip_hash     bytea,
        sweep_transaction_id  uuid,
        created_at            timestamptz   NOT NULL DEFAULT now(),
        updated_at            timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT prefund_requests_pkey PRIMARY KEY (id),
        CONSTRAINT prefund_requests_digest_reason_key UNIQUE (digest, reason),
        CONSTRAINT prefund_requests_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest),
        CONSTRAINT prefund_requests_sweep_transaction_id_fkey FOREIGN KEY (sweep_transaction_id) REFERENCES sweep_transactions (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX prefund_requests_queued ON prefund_requests (created_at) WHERE status = 'queued'`);
    await queryRunner.query(`CREATE INDEX prefund_requests_budget ON prefund_requests (created_at) WHERE status IN ('sent', 'done')`);

    // ------------------------------------------------------------------
    // Events, webhook endpoints, deliveries, attempts, idempotency
    // ------------------------------------------------------------------
    await queryRunner.query(`
      CREATE TABLE events (
        seq           bigserial   NOT NULL,
        id            text        NOT NULL,
        type          text        NOT NULL,
        digest        bytea,
        merchant_id   uuid,
        data          jsonb       NOT NULL,
        dedupe_key    text        NOT NULL,
        created_at    timestamptz NOT NULL DEFAULT now(),
        fanned_out_at timestamptz,
        CONSTRAINT events_pkey PRIMARY KEY (seq),
        CONSTRAINT events_id_key UNIQUE (id),
        CONSTRAINT events_id_check CHECK (id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$'),
        CONSTRAINT events_dedupe_key_key UNIQUE (dedupe_key),
        CONSTRAINT events_digest_fkey FOREIGN KEY (digest) REFERENCES payments (digest),
        CONSTRAINT events_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX events_by_payment ON events (digest, seq) WHERE digest IS NOT NULL`);
    await queryRunner.query(`CREATE INDEX events_by_merchant ON events (merchant_id, seq) WHERE merchant_id IS NOT NULL`);

    await queryRunner.query(`
      CREATE TABLE webhook_endpoints (
        id                uuid        NOT NULL DEFAULT gen_random_uuid(),
        merchant_id       uuid,
        payment_digest    bytea,
        url               text        NOT NULL,
        envelope_version  smallint    NOT NULL DEFAULT 2,
        disabled_at       timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT webhook_endpoints_pkey PRIMARY KEY (id),
        CONSTRAINT webhook_endpoints_url_check CHECK (char_length(url) <= 2048),
        CONSTRAINT webhook_endpoints_owner_xor_check CHECK ((merchant_id IS NULL) <> (payment_digest IS NULL)),
        CONSTRAINT webhook_endpoints_merchant_id_fkey FOREIGN KEY (merchant_id) REFERENCES merchants (id),
        CONSTRAINT webhook_endpoints_payment_digest_fkey FOREIGN KEY (payment_digest) REFERENCES payments (digest)
      )
    `);
    await queryRunner.query(`CREATE INDEX webhook_endpoints_by_merchant ON webhook_endpoints (merchant_id) WHERE merchant_id IS NOT NULL`);
    await queryRunner.query(`CREATE INDEX webhook_endpoints_by_payment ON webhook_endpoints (payment_digest) WHERE payment_digest IS NOT NULL`);

    await queryRunner.query(`
      CREATE TABLE deliveries (
        id                uuid        NOT NULL DEFAULT gen_random_uuid(),
        event_seq         bigint      NOT NULL,
        endpoint_id       uuid        NOT NULL,
        status            text        NOT NULL DEFAULT 'pending',
        attempts          integer     NOT NULL DEFAULT 0,
        next_attempt_at   timestamptz NOT NULL DEFAULT now(),
        last_status_code  smallint,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT deliveries_pkey PRIMARY KEY (id),
        CONSTRAINT deliveries_event_seq_fkey FOREIGN KEY (event_seq) REFERENCES events (seq),
        CONSTRAINT deliveries_endpoint_id_fkey FOREIGN KEY (endpoint_id) REFERENCES webhook_endpoints (id)
      )
    `);
    await queryRunner.query(`CREATE INDEX deliveries_by_event ON deliveries (event_seq)`);

    await queryRunner.query(`
      CREATE TABLE delivery_attempts (
        id              uuid        NOT NULL DEFAULT gen_random_uuid(),
        delivery_id     uuid        NOT NULL,
        attempt         integer     NOT NULL,
        at              timestamptz NOT NULL DEFAULT now(),
        status_code     smallint,
        duration_ms     integer     NOT NULL,
        error           text,
        signer_address  text,
        CONSTRAINT delivery_attempts_pkey PRIMARY KEY (id),
        CONSTRAINT delivery_attempts_delivery_id_attempt_key UNIQUE (delivery_id, attempt),
        CONSTRAINT delivery_attempts_delivery_id_fkey FOREIGN KEY (delivery_id) REFERENCES deliveries (id)
      )
    `);

    await queryRunner.query(`
      CREATE TABLE idempotency_keys (
        scope         text        NOT NULL,
        key           text        NOT NULL,
        request_hash  bytea       NOT NULL,
        status_code   smallint,
        locked_until  timestamptz,
        response      jsonb,
        created_at    timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT idempotency_keys_pkey PRIMARY KEY (scope, key),
        CONSTRAINT idempotency_keys_key_check CHECK (char_length(key) BETWEEN 1 AND 255)
      )
    `);
    await queryRunner.query(`CREATE INDEX idempotency_keys_expiry ON idempotency_keys (created_at)`);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    const tables = [
      'idempotency_keys',
      'delivery_attempts',
      'deliveries',
      'webhook_endpoints',
      'events',
      'prefund_requests',
      'asset_policies',
      'sweep_jobs',
      'sweep_transactions',
      'settlements',
      'sweeper_leases',
      'monitor_leases',
      'monitor_address_cursors',
      'monitor_blocks',
      'monitor_cursors',
      'transfers',
      'watched_deposits',
      'order_payments',
      'orders',
      'payments',
      'destinations',
      'merchant_settings',
      'api_keys',
      'merchant_wallets',
      'merchants',
    ];
    for (const table of tables) {
      await queryRunner.query(`DROP TABLE IF EXISTS ${table}`);
    }
  }
}
