import type { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Hardens payment ID & accumulator constraints (`ID-01`, `DB-01`):
 * - Widens `payments.received_confirmed` and `payments.received_pending` from `numeric(78,0)` to
 *   unconstrained `numeric` so summing multiple max-uint256 transfers never overflows.
 * - Adds `CHECK (scheme BETWEEN 1 AND 255)` and `CHECK (amount IS NULL OR amount > 0)` matching `SPEC.md` `P4`/`P12`.
 */
export class IdHardeningAndNumericAccumulators1766200004000 implements MigrationInterface {
  name = 'IdHardeningAndNumericAccumulators1766200004000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      ALTER TABLE payments
        ALTER COLUMN received_confirmed TYPE numeric,
        ALTER COLUMN received_pending TYPE numeric
    `);
    await queryRunner.query(`
      ALTER TABLE payments
        ADD CONSTRAINT payments_scheme_range CHECK (scheme BETWEEN 1 AND 255) NOT VALID
    `);
    await queryRunner.query(`
      ALTER TABLE payments
        VALIDATE CONSTRAINT payments_scheme_range
    `);
    await queryRunner.query(`
      ALTER TABLE payments
        ADD CONSTRAINT payments_amount_positive CHECK (amount IS NULL OR amount > 0) NOT VALID
    `);
    await queryRunner.query(`
      ALTER TABLE payments
        VALIDATE CONSTRAINT payments_amount_positive
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_amount_positive`);
    await queryRunner.query(`ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_scheme_range`);
    await queryRunner.query(`
      ALTER TABLE payments
        ALTER COLUMN received_confirmed TYPE numeric(78,0),
        ALTER COLUMN received_pending TYPE numeric(78,0)
    `);
  }
}
