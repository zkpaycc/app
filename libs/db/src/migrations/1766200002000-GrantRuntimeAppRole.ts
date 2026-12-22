import type { MigrationInterface, QueryRunner } from 'typeorm';

export class GrantRuntimeAppRole1766200002000 implements MigrationInterface {
  name = 'GrantRuntimeAppRole1766200002000';

  public async up(queryRunner: QueryRunner): Promise<void> {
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

  public async down(queryRunner: QueryRunner): Promise<void> {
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
  }
}
