import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Expand-only migration supporting industry-scale (1M+ address) monitoring and zero-RPC finality promotion:
 * - `monitor_pending_sweep_facts`: buffers tip-ingested sweep facts until canonical finality,
 *   eliminating redundant finality-pass block/log RPC calls.
 * - `monitor_blocks.error_message` + partial failed index: records poison-pill blocks after bounded
 *   retries without stalling chain ingestion or accumulating unbounded retry queues.
 * - `monitor_address_cursors.last_balance` / `last_polled_at`: tracks batched `getMultipleAccounts`
 *   balances and tiered poll schedules for Solana warm/cold accounts.
 * - `watched_deposits` lowercase address & tier indexes for O(log N) Bloom-hit resolution at 10M+ rows.
 */
export class MonitorScaleAndResilience1766200003000 implements MigrationInterface {
  name = 'MonitorScaleAndResilience1766200003000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE monitor_pending_sweep_facts (
        network          text          NOT NULL,
        tx_hash          text          NOT NULL,
        source           text          NOT NULL,
        block_number     numeric(20,0) NOT NULL,
        block_hash       text          NOT NULL,
        block_time       timestamptz   NOT NULL,
        deposit_address  text          NOT NULL,
        deposit_bytes    bytea         NOT NULL,
        asset            text          NOT NULL,
        kind             text          NOT NULL,
        merchant_amount  numeric(78,0) NOT NULL DEFAULT 0,
        fee_amount       numeric(78,0) NOT NULL DEFAULT 0,
        fee_to           text,
        swept_by         text,
        created_at       timestamptz   NOT NULL DEFAULT now(),
        CONSTRAINT monitor_pending_sweep_facts_pkey PRIMARY KEY (network, tx_hash, source)
      )
    `);
    await queryRunner.query(`
      CREATE INDEX monitor_pending_sweep_facts_by_block
        ON monitor_pending_sweep_facts (network, block_number)
    `);

    await queryRunner.query(`
      ALTER TABLE monitor_blocks
        ADD COLUMN error_message text
    `);
    await queryRunner.query(`
      CREATE INDEX monitor_blocks_failed
        ON monitor_blocks (network, block_number)
        WHERE status = 'failed'
    `);

    await queryRunner.query(`
      ALTER TABLE monitor_address_cursors
        ADD COLUMN last_balance numeric(78,0),
        ADD COLUMN last_polled_at timestamptz
    `);

    await queryRunner.query(`
      CREATE INDEX watched_deposits_family_lower_addr
        ON watched_deposits (family, lower(address))
    `);
    await queryRunner.query(`
      CREATE INDEX watched_deposits_tier_reg
        ON watched_deposits (family, network, tier, registered_at)
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS watched_deposits_tier_reg`);
    await queryRunner.query(`DROP INDEX IF EXISTS watched_deposits_family_lower_addr`);
    await queryRunner.query(`
      ALTER TABLE monitor_address_cursors
        DROP COLUMN IF EXISTS last_polled_at,
        DROP COLUMN IF EXISTS last_balance
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS monitor_blocks_failed`);
    await queryRunner.query(`
      ALTER TABLE monitor_blocks
        DROP COLUMN IF EXISTS error_message
    `);
    await queryRunner.query(`DROP INDEX IF EXISTS monitor_pending_sweep_facts_by_block`);
    await queryRunner.query(`DROP TABLE IF EXISTS monitor_pending_sweep_facts`);
  }
}
