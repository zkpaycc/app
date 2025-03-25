import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddWebhookRecord1742912845461 implements MigrationInterface {
  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        CREATE TABLE IF NOT EXISTS webhook_records (
            reference_id UUID PRIMARY KEY,

            url TEXT NOT NULL,
            request_data TEXT NOT NULL,
            response_status integer NOT NULL,
            response_data TEXT,

            created_at timestamp with time zone DEFAULT CURRENT_TIMESTAMP NOT NULL
        );
    `);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
        DROP TABLE IF EXISTS webhook_records;
    `);
  }
}
