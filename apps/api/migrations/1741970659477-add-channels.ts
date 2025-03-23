import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddChannels1741970659477 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE EXTENSION IF NOT EXISTS CITEXT;
      CREATE TABLE IF NOT EXISTS channels (
        id BIGSERIAL PRIMARY KEY,
        chain_id integer NOT NULL,
        target_address CITEXT NOT NULL,
        creator_address CITEXT,
        contract_address CITEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
      );

      CREATE INDEX IF NOT EXISTS channels_target_address_idx ON channels (target_address);
      CREATE INDEX IF NOT EXISTS channels_creator_address_idx ON channels (creator_address);
      CREATE INDEX IF NOT EXISTS channels_contract_address_idx ON channels (contract_address);
      CREATE INDEX IF NOT EXISTS channels_created_at_idx ON channels (created_at);
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      DROP TABLE IF EXISTS channels;
    `);
  }
}
