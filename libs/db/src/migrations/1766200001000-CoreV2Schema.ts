import type { MigrationInterface, QueryRunner } from 'typeorm';

export class CoreV2Schema1766200001000 implements MigrationInterface {
  name = 'CoreV2Schema1766200001000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE merchants (
        id                        uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        display_name              text        NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 120),
        status                    text        NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
        tolerance_bps             integer     NOT NULL DEFAULT 0 CHECK (tolerance_bps BETWEEN 0 AND 1000),
        fast_return_mode          text        NOT NULL DEFAULT 'stablecoins_up_to' CHECK (fast_return_mode IN ('off', 'stablecoins_up_to', 'always')),
        fast_return_max_usd_cents integer     NOT NULL DEFAULT 5000 CHECK (fast_return_max_usd_cents BETWEEN 0 AND 10000000),
        auto_redirect_seconds     integer     NOT NULL DEFAULT 5 CHECK (auto_redirect_seconds BETWEEN 0 AND 60),
        default_redirect_url      text,
        default_cancel_url        text,
        created_at                timestamptz NOT NULL DEFAULT now(),
        updated_at                timestamptz NOT NULL DEFAULT now()
      )
    `);

    await queryRunner.query(`
      CREATE TABLE merchant_actions (
        id           uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id  uuid        NOT NULL REFERENCES merchants(id),
        account      text        NOT NULL,
        action       text        NOT NULL,
        params       jsonb       NOT NULL,
        origin       text        NOT NULL,
        signed_text  text        NOT NULL,
        signature    text        NOT NULL,
        change       jsonb,
        created_at   timestamptz NOT NULL DEFAULT now()
      )
    `);
    await queryRunner.query(`
      CREATE INDEX merchant_actions_merchant_idx
        ON merchant_actions (merchant_id, created_at DESC)
    `);
    await queryRunner.query(`
      CREATE INDEX merchant_actions_destination_changes_idx
        ON merchant_actions (merchant_id, ((change->>'livemode')::boolean), created_at DESC, id DESC)
        WHERE change IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE merchant_wallets (
        id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id       uuid        NOT NULL REFERENCES merchants(id),
        family            text        NOT NULL,
        address           text        NOT NULL,
        verified_chain    text,
        role              text        NOT NULL CHECK (role IN ('owner', 'staff')),
        added_action_id   uuid        REFERENCES merchant_actions(id),
        joined_action_id  uuid        REFERENCES merchant_actions(id),
        removed_action_id uuid        REFERENCES merchant_actions(id),
        added_at          timestamptz NOT NULL DEFAULT now(),
        removed_at        timestamptz,
        CHECK (role <> 'owner' OR removed_at IS NULL),
        CHECK ((removed_at IS NULL) = (removed_action_id IS NULL)),
        CHECK (role = 'owner' OR (added_action_id IS NOT NULL AND joined_action_id IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX merchant_wallets_active_addr
        ON merchant_wallets (family, address)
        WHERE removed_at IS NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX merchant_wallets_one_owner
        ON merchant_wallets (merchant_id)
        WHERE role = 'owner' AND removed_at IS NULL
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
        prefix            text        NOT NULL CHECK (octet_length(prefix) = 8),
        secret_hash       bytea       NOT NULL CHECK (octet_length(secret_hash) = 32),
        scopes            text[]      NOT NULL CHECK (cardinality(scopes) > 0),
        test_mode         boolean     NOT NULL,
        created_action_id uuid        NOT NULL REFERENCES merchant_actions(id),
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
        ON api_keys (merchant_id, created_at DESC, id DESC)
    `);

    await queryRunner.query(`
      CREATE TABLE destinations (
        id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id         uuid        NOT NULL REFERENCES merchants(id),
        network             text        NOT NULL,
        livemode            boolean     NOT NULL,
        destination         bytea       NOT NULL CHECK (octet_length(destination) > 0),
        caip10              text        NOT NULL,
        status              text        NOT NULL CHECK (status IN ('active', 'replaced', 'retired')),
        activated_action_id uuid        NOT NULL REFERENCES merchant_actions(id),
        created_at          timestamptz NOT NULL DEFAULT now(),
        updated_at          timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT destinations_one_per_wallet UNIQUE (merchant_id, network, destination)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX destinations_one_active_per_network
        ON destinations (merchant_id, network)
        WHERE status = 'active'
    `);
    await queryRunner.query(`
      CREATE INDEX destinations_retired
        ON destinations (merchant_id, network, destination)
        INCLUDE (updated_at)
        WHERE status = 'retired'
    `);

    await queryRunner.query(`
      CREATE TABLE payments (
        digest                bytea         PRIMARY KEY CHECK (octet_length(digest) = 32),
        id_bytes              bytea         NOT NULL CHECK (octet_length(id_bytes) BETWEEN 1 AND 512),
        family                text          NOT NULL,
        scheme                smallint      NOT NULL CHECK (scheme >= 1 AND scheme <= 255),
        network               text          NOT NULL,
        anchor                bytea         NOT NULL CHECK (octet_length(anchor) > 0),
        destination           bytea         NOT NULL CHECK (octet_length(destination) > 0),
        destination_caip10    text          NOT NULL,
        asset                 text          NOT NULL,
        amount                numeric(78,0) CHECK (amount IS NULL OR amount > 0),
        quote_expiry          timestamptz,
        deposit_bytes         bytea         NOT NULL CHECK (octet_length(deposit_bytes) > 0),
        deposit_address       text          NOT NULL,
        watch_address         text          NOT NULL,
        ref                   text          NOT NULL CHECK (octet_length(ref) = 10),
        kind                  text          NOT NULL CHECK (kind IN ('single', 'per_customer')),
        livemode              boolean       NOT NULL,
        merchant_id           uuid          REFERENCES merchants(id),
        registered_via        text          NOT NULL,
        registrant_ip_hash    bytea         CHECK (registrant_ip_hash IS NULL OR octet_length(registrant_ip_hash) = 32),
        tolerance_bps         integer       NOT NULL DEFAULT 0 CHECK (tolerance_bps BETWEEN 0 AND 1000),
        sweep_threshold       numeric(78,0) NOT NULL DEFAULT 0 CHECK (sweep_threshold >= 0),
        resolution            text          CHECK (resolution IS NULL OR resolution IN ('marked_paid', 'ignored')),
        metadata              jsonb         NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
        reference_id          text,
        redirect_url          text,
        cancel_url            text,
        return_on             text          NOT NULL DEFAULT 'confirmed' CHECK (return_on IN ('detected', 'confirmed')),
        auto_redirect_seconds integer       NOT NULL DEFAULT 5 CHECK (auto_redirect_seconds BETWEEN 0 AND 60),
        status                text          NOT NULL DEFAULT 'waiting',
        amount_status         text          NOT NULL DEFAULT 'waiting',
        settlement_status     text          NOT NULL DEFAULT 'none',
        exceptions            text[]        NOT NULL DEFAULT '{}'::text[],
        received_confirmed    numeric       NOT NULL DEFAULT 0 CHECK (received_confirmed >= 0),
        received_in_time      numeric       NOT NULL DEFAULT 0 CHECK (received_in_time >= 0 AND received_in_time <= received_confirmed),
        received_pending      numeric       NOT NULL DEFAULT 0 CHECK (received_pending >= 0),
        paid_at               timestamptz,
        state_version         integer       NOT NULL DEFAULT 0 CHECK (state_version >= 0),
        created_at            timestamptz   NOT NULL DEFAULT now(),
        updated_at            timestamptz   NOT NULL DEFAULT now(),
        CHECK (family = split_part(network, ':', 1)),
        CHECK (kind <> 'single' OR amount IS NOT NULL),
        CHECK (merchant_id IS NOT NULL OR reference_id IS NULL)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX payments_watch_idx
        ON payments (family, watch_address)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_watch_network_created_idx
        ON payments (network, created_at ASC, watch_address ASC)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_list
        ON payments (merchant_id, livemode, status, asset, kind, created_at DESC, digest DESC)
        WHERE merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX payments_reference
        ON payments (merchant_id, livemode, lower(reference_id), created_at DESC, digest DESC)
        WHERE merchant_id IS NOT NULL AND reference_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX payments_ref_idx ON payments (ref)
    `);
    await queryRunner.query(`
      CREATE INDEX payments_undecided
        ON payments (merchant_id, livemode, amount_status, exceptions, created_at DESC, digest DESC,
                     status, network, asset, kind)
        WHERE merchant_id IS NOT NULL AND resolution IS NULL
          AND (cardinality(exceptions) > 0 OR amount_status = 'partial')
    `);
    await queryRunner.query(`
      CREATE INDEX payments_channels_by_destination
        ON payments (merchant_id, network, destination, created_at DESC)
        WHERE kind = 'per_customer' AND merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX payments_channel_reuse
        ON payments (merchant_id, network, asset, reference_id, destination, created_at DESC, digest DESC)
        WHERE kind = 'per_customer' AND merchant_id IS NOT NULL AND reference_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE transfers (
        id                     bigint        PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        network                text          NOT NULL,
        tx_hash                text          NOT NULL,
        direction              text          NOT NULL DEFAULT 'in' CHECK (direction IN ('in', 'sweep')),
        source                 text          NOT NULL,
        block_number           numeric(20,0) NOT NULL CHECK (block_number >= 0),
        block_hash             text          NOT NULL,
        block_time             timestamptz   NOT NULL,
        deposit_bytes          bytea         NOT NULL,
        from_address           text,
        asset                  text          NOT NULL,
        amount                 numeric(78,0) NOT NULL CHECK (amount >= 0),
        fee_amount             numeric(78,0) NOT NULL DEFAULT 0 CHECK (fee_amount >= 0),
        status                 text          NOT NULL CHECK (status IN ('detected', 'confirmed', 'dropped')),
        match                  text          NOT NULL,
        digest                 bytea         REFERENCES payments(digest),
        detected_at            timestamptz   NOT NULL DEFAULT now(),
        confirmed_at           timestamptz,
        CONSTRAINT transfers_unique_fact UNIQUE (network, tx_hash, direction, source),
        CHECK (direction = 'sweep' OR fee_amount = 0),
        CHECK ((match = 'unknown_asset') = (digest IS NULL))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_payment
        ON transfers (digest, direction, block_time DESC, id DESC)
        WHERE digest IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_pending_payment
        ON transfers (digest)
        WHERE status = 'detected'
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_pending_block
        ON transfers (network, block_number)
        WHERE status = 'detected'
    `);
    await queryRunner.query(`
      CREATE INDEX transfers_unknown_asset
        ON transfers (deposit_bytes)
        WHERE match = 'unknown_asset'
    `);

    await queryRunner.query(`
      CREATE TABLE operator_txs (
        id             uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
        network        text          NOT NULL,
        signer_address text          NOT NULL,
        nonce          numeric(20,0) CHECK (nonce IS NULL OR nonce >= 0),
        purpose        text          NOT NULL CHECK (purpose IN ('sweep', 'evacuate', 'cancel')),
        raw_tx         bytea         NOT NULL,
        tx_hash        text          NOT NULL,
        fee_cap        numeric(78,0) NOT NULL CHECK (fee_cap >= 0),
        valid_until    numeric(20,0) CHECK (valid_until IS NULL OR valid_until >= 0),
        status         text          NOT NULL CHECK (status IN ('signed', 'broadcast', 'included', 'reverted', 'replaced', 'expired')),
        digests        bytea[]       NOT NULL,
        replaces_id    uuid          REFERENCES operator_txs(id),
        broadcast_at   timestamptz,
        created_at     timestamptz   NOT NULL DEFAULT now(),
        updated_at     timestamptz   NOT NULL DEFAULT now(),
        CHECK (replaces_id IS NULL OR replaces_id <> id),
        CHECK (status <> 'broadcast' OR broadcast_at IS NOT NULL)
      )
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX operator_txs_network_hash
        ON operator_txs (network, tx_hash)
    `);
    await queryRunner.query(`
      CREATE INDEX operator_txs_in_flight
        ON operator_txs (network, created_at)
        WHERE status IN ('signed', 'broadcast')
    `);
    await queryRunner.query(`
      CREATE INDEX operator_txs_nonce
        ON operator_txs (network, signer_address, nonce)
        WHERE nonce IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX operator_txs_spending
        ON operator_txs (network, signer_address, created_at)
        INCLUDE (nonce, fee_cap)
        WHERE status NOT IN ('expired', 'replaced')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX operator_txs_one_per_nonce
        ON operator_txs (network, signer_address, nonce)
        WHERE replaces_id IS NULL AND nonce IS NOT NULL AND status IN ('signed', 'broadcast')
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX operator_txs_one_replacement
        ON operator_txs (replaces_id)
        WHERE replaces_id IS NOT NULL AND status IN ('signed', 'broadcast')
    `);

    await queryRunner.query(`
      CREATE TABLE unswept_balances (
        digest          bytea       NOT NULL REFERENCES payments(digest),
        asset           text        NOT NULL,
        amount          numeric     NOT NULL CHECK (amount >= 0),
        is_refused      boolean     NOT NULL DEFAULT false,
        waiting_since   timestamptz NOT NULL DEFAULT now(),
        attempts        integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        next_attempt_at timestamptz DEFAULT now(),
        last_error      text,
        max_batch_size  integer     CHECK (max_batch_size IS NULL OR max_batch_size >= 1),
        operator_tx_id  uuid        REFERENCES operator_txs(id),
        mined_tx_id     uuid        REFERENCES operator_txs(id),
        PRIMARY KEY (digest, asset),
        CHECK (NOT (operator_tx_id IS NOT NULL AND mined_tx_id IS NOT NULL))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX unswept_balances_sweepable
        ON unswept_balances (asset, amount)
        INCLUDE (digest, next_attempt_at, waiting_since, attempts)
        WHERE operator_tx_id IS NULL AND next_attempt_at IS NOT NULL AND amount > 0
    `);
    await queryRunner.query(`
      CREATE INDEX unswept_balances_in_flight
        ON unswept_balances (operator_tx_id)
        WHERE operator_tx_id IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE events (
        seq           bigint      PRIMARY KEY GENERATED ALWAYS AS IDENTITY,
        id            text        NOT NULL UNIQUE,
        type          text        NOT NULL,
        digest        bytea       REFERENCES payments(digest),
        merchant_id   uuid        REFERENCES merchants(id),
        livemode      boolean     NOT NULL,
        data          jsonb       NOT NULL CHECK (jsonb_typeof(data) = 'object'),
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
        ON events (merchant_id, livemode, type, seq DESC)
        WHERE merchant_id IS NOT NULL AND type <> 'payment.state_changed'
    `);
    await queryRunner.query(`
      CREATE INDEX events_digest_list
        ON events (digest, livemode, type, seq DESC)
        WHERE digest IS NOT NULL AND type <> 'payment.state_changed'
    `);

    await queryRunner.query(`
      CREATE TABLE webhook_endpoints (
        id                uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
        merchant_id       uuid        REFERENCES merchants(id),
        payment_digest    bytea       REFERENCES payments(digest),
        url               text        NOT NULL,
        envelope_version  smallint    NOT NULL DEFAULT 2 CHECK (envelope_version >= 2),
        status            text        NOT NULL DEFAULT 'active' CHECK (status IN ('verifying', 'active', 'failing')),
        pending_url       text,
        pending_types     text[]      CHECK (pending_types IS NULL OR cardinality(pending_types) > 0),
        pending_types_set boolean     NOT NULL DEFAULT false,
        failing_since     timestamptz,
        tried_at          timestamptz,
        types             text[]      CHECK (types IS NULL OR cardinality(types) > 0),
        deleted_at        timestamptz,
        created_at        timestamptz NOT NULL DEFAULT now(),
        updated_at        timestamptz NOT NULL DEFAULT now(),
        CHECK ((merchant_id IS NOT NULL) <> (payment_digest IS NOT NULL)),
        CHECK (pending_url IS NOT NULL OR (NOT pending_types_set AND pending_types IS NULL)),
        CHECK (payment_digest IS NULL OR (pending_url IS NULL AND NOT pending_types_set AND pending_types IS NULL AND types IS NULL AND deleted_at IS NULL))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_endpoints_merchant_idx
        ON webhook_endpoints (merchant_id)
        WHERE merchant_id IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE UNIQUE INDEX webhook_endpoints_inline_payment
        ON webhook_endpoints (payment_digest)
        WHERE payment_digest IS NOT NULL
    `);

    await queryRunner.query(`
      CREATE TABLE webhook_deliveries (
        event_seq              bigint      NOT NULL REFERENCES events(seq),
        endpoint_id            uuid        NOT NULL REFERENCES webhook_endpoints(id),
        type                   text        NOT NULL,
        livemode               boolean     NOT NULL,
        receiver               text        NOT NULL,
        ping_url               text,
        status                 text        NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'delivered', 'failed')),
        attempts               integer     NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        attempts_before_resend integer     NOT NULL DEFAULT 0 CHECK (attempts_before_resend >= 0 AND attempts_before_resend <= attempts),
        attempt_log            jsonb       NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(attempt_log) = 'array'),
        next_attempt_at        timestamptz DEFAULT now(),
        gives_up_at            timestamptz NOT NULL,
        created_at             timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY (event_seq, endpoint_id),
        CHECK ((next_attempt_at IS NOT NULL) = (status IN ('pending', 'retrying')))
      )
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_deliveries_open
        ON webhook_deliveries (receiver, next_attempt_at)
        WHERE next_attempt_at IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_deliveries_due
        ON webhook_deliveries (next_attempt_at, receiver)
        INCLUDE (endpoint_id, ping_url)
        WHERE next_attempt_at IS NOT NULL
    `);
    await queryRunner.query(`
      CREATE INDEX webhook_deliveries_endpoint_list
        ON webhook_deliveries (endpoint_id, livemode, type, event_seq DESC)
    `);

    await queryRunner.query(`
      DO $$
      BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'zkpay_app') THEN
          GRANT USAGE ON SCHEMA public TO zkpay_app;
          GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO zkpay_app;
          REVOKE UPDATE, DELETE ON TABLE merchant_actions FROM zkpay_app;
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
    await queryRunner.query(`DROP TABLE IF EXISTS unswept_balances CASCADE`);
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
