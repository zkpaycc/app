import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ProcessHeartbeats1766200000000 implements MigrationInterface {
  name = 'ProcessHeartbeats1766200000000';

  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`
      CREATE TABLE process_heartbeats (
        role          text        NOT NULL,
        instance_id   text        NOT NULL,
        image_digest  text        NOT NULL,
        ready         boolean     NOT NULL,
        at            timestamptz NOT NULL,
        CONSTRAINT process_heartbeats_pkey PRIMARY KEY (role, instance_id)
      )
    `);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS process_heartbeats`);
  }
}
