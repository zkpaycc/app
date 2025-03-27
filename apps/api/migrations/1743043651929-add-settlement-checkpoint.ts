import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddSettlementCheckpoint1743043651929
  implements MigrationInterface
{
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        CREATE TABLE IF NOT EXISTS settlement_checkpoints (
            timestamp TIMESTAMP WITH TIME ZONE NOT NULL PRIMARY KEY
        );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        DROP TABLE IF EXISTS settlement_checkpoints;
    `);
  }
}
