import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Clean 11-table v2.0 PostgreSQL 18 schema (`API-02`, `D-167`, `D-168`, `D-175`):
 * 1.  `merchants`          — merchant profile & 1:1 settings (`tolerance_bps`)
 * 2.  `merchant_wallets`   — owner & staff operational wallets (CAIP-122 verified)
 * 3.  `api_keys`           — hashed `zk_live_`/`zk_test_` server keys + scopes
 * 4.  `destinations`       — owner-signed pinned payout allowlist (`D-101`)
 * 5.  `merchant_actions`   — unified signed audit log (destination changes, wallet/key ops)
 * 6.  `payments`           — core payment channel keyed by `digest`; includes the indexed
 *                            `watch_address` the monitor looks blocks up by
 * 7.  `transfers`          — unified on-chain ledger (`direction IN ('in', 'sweep')`, covers both
 *                            incoming deposits and finalized/pending sweep settlements)
 * 8.  `operator_txs`       — pre-broadcast KMS signed txs & EVM nonce/RBF tracking (sweeps & evacuations)
 * 9.  `events`             — ACID transactional outbox (BullMQ 6 replays from here if Redis flushes)
 * 10. `webhook_endpoints`  — merchant endpoints + anonymous inline URLs
 * 11. `webhook_deliveries` — append-only attempt audit log (BullMQ 6 owns scheduling & 3-day backoff)
 *
 * The api, monitor and worker sign in as `zkpay_app`, which may read and write every table but `migrations`.
 */
export class CoreV2Schema1766200001000 implements MigrationInterface {
  name = 'CoreV2Schema1766200001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE EXTENSION IF NOT EXISTS pgcrypto`);

    await queryRunner.query(`
      CREATE TABLE merchants (
        id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        display_name        text,
        status              text        NOT NULL DEFAULT 'active',
        tolerance_bps       integer     NOT NULL DEFAULT 0 CHECK (tolerance_bps BETWEEN 0 AND 1000),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE merchant_actions (
        id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id  uuid        NOT NULL REFERENCES merchants(id),
        account      text        NOT NULL,
        action       text        NOT NULL,
        family       text,
        params       jsonb       NOT NULL,
        params_hash  bytea       NOT NULL CHECK (octet_length(params_hash) = 32),
        origin       text        NOT NULL,
        signed_text  text        NOT NULL,
        signature    text        NOT NULL,
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX merchant_actions_merchant_idx
        ON merchant_actions (merchant_id, action, created_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE merchant_wallets (
        id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id       uuid        NOT NULL REFERENCES merchants(id),
        family            text        NOT NULL,
        address           text        NOT NULL,
        verified_chain    text,
        role              text        NOT NULL CHECK (role IN ('owner', 'staff')),
        link_signature    text,
        added_action_id   uuid        REFERENCES merchant_actions(id),
        joined_action_id  uuid        REFERENCES merchant_actions(id),
        removed_action_id uuid        REFERENCES merchant_actions(id),
        added_at          timestamptz NOT NULL DEFAULT now(),
        removed_at        timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX merchant_wallets_active_addr
        ON merchant_wallets (family, address)
        WHERE removed_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX merchant_wallets_merchant_idx
        ON merchant_wallets (merchant_id)
        WHERE removed_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE api_keys (
        id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id       uuid        NOT NULL REFERENCES merchants(id),
        name              text        NOT NULL DEFAULT 'API Key',
        prefix            text        NOT NULL,
        secret_hash       bytea       NOT NULL CHECK (octet_length(secret_hash) = 32),
        scopes            text[]      NOT NULL,
        test_mode         boolean     NOT NULL,
        created_action_id uuid        REFERENCES merchant_actions(id),
        last_used_at      timestamptz,
        revoked_at        timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX api_keys_active_prefix
        ON api_keys (prefix)
        WHERE revoked_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX api_keys_merchant_idx
        ON api_keys (merchant_id, created_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE destinations (
        id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id     uuid        NOT NULL REFERENCES merchants(id),
        family          text        NOT NULL,
        destination     bytea       NOT NULL,
        caip10          text        NOT NULL,
        status          text        NOT NULL CHECK (status IN ('active', 'retired')),
        owner_signature text        NOT NULL,
        created_at      timestamptz NOT NULL DEFAULT now(),
        updated_at      timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX destinations_merchant_family_dest
        ON destinations (merchant_id, family, destination)
        WHERE status = 'active'
    `);
    await queryRunner.query(`
      CREATE INDEX destinations_merchant_idx
        ON destinations (merchant_id, created_at DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE payments (
        digest                bytea         PRIMARY KEY CHECK (octet_length(digest) = 32),
        id_bytes              bytea         NOT NULL CHECK (octet_length(id_bytes) BETWEEN 1 AND 512),
        format                smallint      NOT NULL DEFAULT 2 CHECK (format = 2),
        family                text          NOT NULL,
        scheme                smallint      NOT NULL CHECK (scheme >= 1 AND scheme <= 255),
        network_ref           bytea         NOT NULL,
        network               text          NOT NULL,
        anchor                bytea         NOT NULL,
        destination           bytea         NOT NULL,
        destination_caip10    text          NOT NULL,
        nonce                 bytea         NOT NULL CHECK (octet_length(nonce) = 16),
        terms                 bytea         NOT NULL DEFAULT ''::bytea,
        asset                 text          NOT NULL,
        amount                numeric(78,0) CHECK (amount IS NULL OR amount > 0),
        quote_expiry          timestamptz,
        deposit_bytes         bytea         NOT NULL,
        deposit_address       text          NOT NULL,
        watch_address         text          NOT NULL,
        ref                   char(10)      NOT NULL,
        kind                  text          NOT NULL CHECK (kind IN ('single', 'reusable', 'per_customer')),
        livemode              boolean       NOT NULL,
        merchant_id           uuid          REFERENCES merchants(id),
        registered_via        text          NOT NULL,
        registrant_ip_hash    bytea         CHECK (registrant_ip_hash IS NULL OR octet_length(registrant_ip_hash) = 32),
        tolerance_bps         integer       NOT NULL DEFAULT 0 CHECK (tolerance_bps BETWEEN 0 AND 1000),
        sweep_threshold       numeric(78,0) NOT NULL DEFAULT 0,
        resolution            text          CHECK (resolution IS NULL OR resolution IN ('marked_paid', 'refunded', 'ignored')),
        refund_tx_hash        text,
        metadata              jsonb         NOT NULL DEFAULT '{}'::jsonb,
        reference_id          text,
        redirect_url          text,
        status                text          NOT NULL DEFAULT 'waiting',
        amount_status         text          NOT NULL DEFAULT 'waiting',
        settlement_status     text          NOT NULL DEFAULT 'none',
        exceptions            text[]        NOT NULL DEFAULT '{}'::text[],
        received_confirmed    numeric       NOT NULL DEFAULT 0,
        received_pending      numeric       NOT NULL DEFAULT 0,
        first_seen_at         timestamptz,
        paid_at               timestamptz,
        status_changed_at     timestamptz,
        destination_retired_at timestamptz,
        state_version         integer       NOT NULL DEFAULT 0,
        created_at            timestamptz   NOT NULL DEFAULT now(),
        updated_at            timestamptz   NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX payments_watch_idx
        ON payments (family, watch_address)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_watch_network_idx
        ON payments (family, network, watch_address)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_watch_created_idx
        ON payments (family, created_at DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_merchant_list
        ON payments (merchant_id, created_at DESC, digest DESC)
        WHERE merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX payments_merchant_status
        ON payments (merchant_id, status, created_at DESC)
        WHERE merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX payments_ref_idx ON payments (ref)
    `);

    await queryRunner.query(`
      CREATE TABLE transfers (
        id                     bigint        PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        network                text          NOT NULL,
        tx_hash                text          NOT NULL,
        direction              text          NOT NULL DEFAULT 'in' CHECK (direction IN ('in', 'sweep')),
        source                 text          NOT NULL,
        block_number           numeric(20,0) NOT NULL,
        block_hash             text          NOT NULL,
        block_time             timestamptz   NOT NULL,
        deposit_bytes          bytea         NOT NULL,
        from_address           text,
        asset                  text          NOT NULL,
        amount                 numeric(78,0) NOT NULL CHECK (amount >= 0),
        fee_amount             numeric(78,0) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
        fee_to                 text,
        method                 text          NOT NULL,
        status                 text          NOT NULL CHECK (status IN ('detected', 'confirmed', 'dropped')),
        role                   text          NOT NULL DEFAULT 'payment' CHECK (role IN ('payment', 'internal', 'sweep')),
        match                  text,
        digest                 bytea         REFERENCES payments(digest),
        detected_at            timestamptz   NOT NULL DEFAULT now(),
        confirmed_at           timestamptz,
        CONSTRAINT transfers_unique_fact UNIQUE (network, tx_hash, direction, source)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_digest_idx
        ON transfers (digest, direction)
        WHERE digest IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_tx_lookup
        ON transfers (network, tx_hash)
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_pending_block
        ON transfers (network, block_number)
        WHERE status = 'detected'
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_confirmed_sweeps
        ON transfers (network, block_time DESC, tx_hash DESC)
        WHERE direction = 'sweep' AND status = 'confirmed' AND match = 'swept'
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_quarantine
        ON transfers (network, detected_at)
        WHERE digest IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE operator_txs (
        id             uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
        network        text          NOT NULL,
        signer_address text          NOT NULL,
        nonce          numeric(20,0),
        purpose        text          NOT NULL CHECK (purpose IN ('sweep', 'evacuate')),
        unsigned       bytea         NOT NULL,
        raw_tx         bytea         NOT NULL,
        tx_hash        text          NOT NULL,
        fee_cap        numeric(78,0),
        fee_params     jsonb         NOT NULL DEFAULT '{}'::jsonb,
        status         text          NOT NULL CHECK (status IN ('signed', 'broadcast', 'included', 'reverted', 'replaced', 'expired')),
        digests        bytea[]       NOT NULL,
        replaces_id    uuid          REFERENCES operator_txs(id),
        broadcast_at   timestamptz,
        included_block numeric(20,0),
        created_at     timestamptz   NOT NULL DEFAULT now(),
        updated_at     timestamptz   NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX operator_txs_network_hash
        ON operator_txs (network, tx_hash)
    `);
    await queryRunner.query(`
      CREATE INDEX operator_txs_inflight
        ON operator_txs (network, status, created_at)
        WHERE status IN ('signed', 'broadcast')
    `);

    await queryRunner.query(`
      CREATE TABLE events (
        seq           bigint      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        id            text        NOT NULL UNIQUE,
        type          text        NOT NULL,
        digest        bytea       REFERENCES payments(digest),
        merchant_id   uuid        REFERENCES merchants(id),
        data          jsonb       NOT NULL,
        dedupe_key    text        NOT NULL UNIQUE,
        created_at    timestamptz NOT NULL DEFAULT now(),
        fanned_out_at timestamptz
      )
    `);
    await queryRunner.query(`
      CREATE INDEX events_outbox_pending
        ON events (seq ASC)
        WHERE fanned_out_at IS NULL
    `);
    await queryRunner.query(`
      CREATE INDEX events_merchant_list
        ON events (merchant_id, seq DESC)
        WHERE merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX events_digest_list
        ON events (digest, seq DESC)
        WHERE digest IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE webhook_endpoints (
        id               uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id      uuid        REFERENCES merchants(id),
        payment_digest   bytea       REFERENCES payments(digest),
        url              text        NOT NULL,
        envelope_version smallint    NOT NULL DEFAULT 2,
        status           text        NOT NULL DEFAULT 'active' CHECK (status IN ('verifying', 'active', 'failing', 'disabled')),
        pending_url      text,
        failing_since    timestamptz,
        types            text[],
        disabled_at      timestamptz,
        deleted_at       timestamptz,
        created_at       timestamptz NOT NULL DEFAULT now(),
        updated_at       timestamptz NOT NULL DEFAULT now(),
        CHECK ((merchant_id IS NOT NULL) <> (payment_digest IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_endpoints_merchant_idx
        ON webhook_endpoints (merchant_id)
        WHERE merchant_id IS NOT NULL AND deleted_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX webhook_endpoints_inline_payment
        ON webhook_endpoints (payment_digest)
        WHERE merchant_id IS NULL AND payment_digest IS NOT NULL AND deleted_at IS NULL
    `);

    await queryRunner.query(`
      CREATE TABLE webhook_deliveries (
        id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        event_seq      bigint      NOT NULL REFERENCES events(seq),
        endpoint_id    uuid        NOT NULL REFERENCES webhook_endpoints(id),
        attempt        integer     NOT NULL,
        status         text        NOT NULL CHECK (status IN ('succeeded', 'retrying', 'failed')),
        status_code    smallint,
        duration_ms    integer     NOT NULL,
        error          text,
        signer_address text,
        created_at     timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_deliveries_event_idx
        ON webhook_deliveries (event_seq, endpoint_id, attempt)
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_deliveries_endpoint_idx
        ON webhook_deliveries (endpoint_id, created_at DESC)
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zkpay_app') THEN
          GRANT USAGE ON SCHEMA public TO zkpay_app;
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zkpay_app;
          IF to_regclass('public.migrations') IS NOT NULL THEN
            REVOKE INSERT, UPDATE, DELETE ON TABLE public.migrations FROM zkpay_app;
          END IF;
          GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO zkpay_app;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public
            GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO zkpay_app;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public
            GRANT USAGE, SELECT ON SEQUENCES TO zkpay_app;
        END IF;
      END
      $$;
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zkpay_app') THEN
          ALTER DEFAULT PRIVILEGES IN SCHEMA public
            REVOKE SELECT, INSERT, UPDATE, DELETE ON TABLES FROM zkpay_app;
          ALTER DEFAULT PRIVILEGES IN SCHEMA public
            REVOKE USAGE, SELECT ON SEQUENCES FROM zkpay_app;
          REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA public FROM zkpay_app;
          REVOKE ALL PRIVILEGES ON ALL SEQUENCES IN SCHEMA public FROM zkpay_app;
          REVOKE USAGE ON SCHEMA public FROM zkpay_app;
        END IF;
      END
      $$;
    `);
    await queryRunner.query(`DROP TABLE IF EXISTS webhook_deliveries CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS webhook_endpoints CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS events CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS operator_txs CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS transfers CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS payments CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS destinations CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS api_keys CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS merchant_wallets CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS merchant_actions CASCADE`);
    await queryRunner.query(`DROP TABLE IF EXISTS merchants CASCADE`);
  }
}
